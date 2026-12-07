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

  function parseIsoClockParts(ts) {
    const s = String(ts || "");
    if (window.ForecastTime && typeof window.ForecastTime.clockParts === "function") {
      const parts = window.ForecastTime.clockParts(s);
      if (parts) return parts;
    }
    const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2}))?/);
    if (m) {
      return { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), hh: m[4] || "00", mm: m[5] || "00" };
    }
    const dt = new Date(s);
    if (Number.isFinite(dt.getTime())) {
      return {
        y: dt.getUTCFullYear(),
        mo: dt.getUTCMonth() + 1,
        d: dt.getUTCDate(),
        hh: String(dt.getUTCHours()).padStart(2, "0"),
        mm: String(dt.getUTCMinutes()).padStart(2, "0"),
      };
    }
    return null;
  }

  function formatAxisTime(row, mode) {
    const ts = row?.timestamp || row?.timestamp_utc || "";
    if (row?.axis_label) return String(row.axis_label);
    const pt = parseIsoClockParts(ts);
    if (!pt) return fmtShortTime(ts);
    if (mode === "day") return `${pt.hh}:${pt.mm}`;
    if (mode === "month") return `${pt.d}日`;
    if (mode === "year") return `${pt.mo}月`;
    return fmtShortTime(ts);
  }

  function formatReadoutTime(row, mode) {
    const ts = row?.timestamp || row?.timestamp_utc || "";
    const pt = parseIsoClockParts(ts);
    if (!pt) return fmtShortTime(ts);
    const mo2 = String(pt.mo).padStart(2, "0");
    const d2 = String(pt.d).padStart(2, "0");
    if (mode === "day") return `${pt.y}-${mo2}-${d2} ${pt.hh}:${pt.mm}`;
    if (mode === "month") return `${pt.y}-${mo2}-${d2}`;
    if (mode === "year") return `${pt.y}年${pt.mo}月`;
    return fmtShortTime(ts);
  }

  function fmtShortTime(ts) {
    if (window.ForecastTime && typeof window.ForecastTime.format === "function") {
      return window.ForecastTime.format(ts);
    }
    const d = new Date(ts);
    if (!Number.isFinite(d.getTime())) return String(ts || "");
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }

  /**
   * 测量 SVG 容器的真实 CSS 像素宽高，确保 viewBox 1:1 匹配物理像素，避免文字随缩放失真。
   */
  function measureBox(svg, fallbackW, fallbackH) {
    if (!svg) return { width: fallbackW, height: fallbackH, measured: false };
    const rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    if (rect && rect.width >= 90 && rect.height >= 54) {
      return { width: Math.round(rect.width), height: Math.round(rect.height), measured: true };
    }
    return { width: fallbackW, height: fallbackH, measured: false };
  }

  const resizeRegistry = new WeakMap();
  const sharedResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver((entries) => {
          for (const entry of entries) {
            const rec = resizeRegistry.get(entry.target);
            if (!rec) continue;
            const w = Math.round(entry.contentRect.width);
            const h = Math.round(entry.contentRect.height);
            if (w < 90 || h < 54) continue;
            if (Math.abs(w - rec.w) <= 6 && Math.abs(h - rec.h) <= 6) continue;
            clearTimeout(rec.timer);
            rec.timer = setTimeout(() => {
              if (!entry.target.isConnected) return;
              rec.w = w;
              rec.h = h;
              rec.draw(w, h);
            }, 90);
          }
        })
      : null;

  /**
   * 为 SVG 图表绑定防抖 ResizeObserver：容器缩放或隐藏页签切回可见时自动按真实像素重绘。
   */
  function bindAutoRedraw(svg, drawFn, initW, initH) {
    if (!svg || !sharedResizeObserver) return;
    const prev = resizeRegistry.get(svg);
    if (prev && prev.timer) clearTimeout(prev.timer);
    resizeRegistry.set(svg, { w: initW, h: initH, draw: drawFn, timer: null });
    sharedResizeObserver.observe(svg);
  }

  function approxTextWidth(str, fontSize = 11.5, bold = false) {
    let units = 0;
    for (const ch of String(str || "")) {
      const code = ch.charCodeAt(0);
      if (code > 127) {
        units += 1.06;
      } else if (/[A-ZWM@%]/.test(ch)) {
        units += 0.68;
      } else if (/[il1.,:;!| ]/.test(ch)) {
        units += 0.44;
      } else {
        units += 0.62;
      }
    }
    return units * fontSize * (bold ? 1.06 : 1);
  }

  /**
   * 实测 SVG 文本节点宽度：优先采用浏览器渲染后的 getComputedTextLength()，
   * 当节点未挂载或离屏返回 0 时回退至改进的中英文/粗体宽度估算。
   */
  function measureSvgText(node, text, fontSize = 11, bold = false) {
    if (node && typeof node.getComputedTextLength === "function") {
      try {
        const len = node.getComputedTextLength();
        if (Number.isFinite(len) && len > 0) return len;
      } catch (_e) {
        // 忽略离屏或未渲染环境下的异常，回退估算
      }
    }
    return approxTextWidth(text, fontSize, bold);
  }

  /**
   * 按最大可用宽度裁剪 SVG 文本节点内容，仅超宽时于末尾附加省略号。
   */
  function truncateSvgText(node, text, maxW, fontSize = 11, bold = false) {
    const str = String(text ?? "");
    if (!str || maxW <= 0) {
      if (node) node.textContent = "";
      return "";
    }
    if (node) node.textContent = str;
    if (measureSvgText(node, str, fontSize, bold) <= maxW) return str;
    const ellipsis = "…";
    if (node) node.textContent = ellipsis;
    if (measureSvgText(node, ellipsis, fontSize, bold) > maxW) {
      if (node) node.textContent = "";
      return "";
    }
    let lo = 0;
    let hi = str.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const cand = `${str.slice(0, mid)}${ellipsis}`;
      if (node) node.textContent = cand;
      if (measureSvgText(node, cand, fontSize, bold) <= maxW) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const finalStr = lo > 0 ? `${str.slice(0, lo)}${ellipsis}` : ellipsis;
    if (node) node.textContent = finalStr;
    return finalStr;
  }

  /**
   * 计算 SVG 悬浮提示框坐标：自动左右翻转并严格钳位在绘图区安全边界内（含纵向防越界）。
   */
  function clampSvgTipPos(cx, boxW, boxH, pad, plotW, plotH, preferY, gap = 10) {
    const rawX = cx + gap + boxW > pad.l + plotW - 4 ? cx - boxW - gap : cx + gap;
    const minX = pad.l + 4;
    const maxX = Math.max(minX, pad.l + plotW - boxW - 4);
    const tx = Math.max(minX, Math.min(maxX, rawX));

    const minY = pad.t + 2;
    const maxY = Math.max(minY, pad.t + plotH - boxH - 2);
    const ty = Math.max(minY, Math.min(maxY, preferY));
    return { tx, ty };
  }

  /**
   * 生成平滑单调贝塞尔路径（支持含空值的分段曲线，防过冲不失真）
   */
  function buildSeriesPath(points, smooth = false) {
    if (!points.length) return "";
    const segments = [];
    let cur = [];
    for (const pt of points) {
      if (pt) cur.push(pt);
      else if (cur.length) { segments.push(cur); cur = []; }
    }
    if (cur.length) segments.push(cur);
    let d = "";
    for (const seg of segments) {
      if (seg.length === 1) {
        d += `M ${seg[0][0].toFixed(2)} ${seg[0][1].toFixed(2)} `;
        continue;
      }
      d += `M ${seg[0][0].toFixed(2)} ${seg[0][1].toFixed(2)} `;
      if (!smooth || seg.length < 3) {
        for (let i = 1; i < seg.length; i++) {
          d += `L ${seg[i][0].toFixed(2)} ${seg[i][1].toFixed(2)} `;
        }
        continue;
      }
      for (let i = 0; i < seg.length - 1; i++) {
        const p0 = seg[Math.max(0, i - 1)];
        const p1 = seg[i];
        const p2 = seg[i + 1];
        const p3 = seg[Math.min(seg.length - 1, i + 2)];
        const dx = p2[0] - p1[0];
        const cp1x = p1[0] + dx / 3;
        const cp2x = p2[0] - dx / 3;
        const m1 = (p2[1] - p0[1]) / 6;
        const m2 = (p3[1] - p1[1]) / 6;
        const lo = Math.min(p1[1], p2[1]);
        const hi = Math.max(p1[1], p2[1]);
        const cp1y = Math.max(lo, Math.min(hi, p1[1] + m1));
        const cp2y = Math.max(lo, Math.min(hi, p2[1] - m2));
        d += `C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2[0].toFixed(2)} ${p2[1].toFixed(2)} `;
      }
    }
    return d.trim();
  }

  /**
   * 渲染多曲线交互折线图（支持单轴/双物理 Y 轴/归一化、平滑曲线、十字准星与键盘逐点读数）
   */
  function renderLineChart(svg, rows, specs, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 920, options.height || 260);
      const width = box.width;
      const height = box.height;
      const dualAxis = Boolean(options.dualAxis) && specs.some((s) => s.axis === "right") && specs.some((s) => s.axis !== "right");
      const smooth = Boolean(options.smooth);
      const pad = { l: 52, r: dualAxis ? 52 : 18, t: 22, b: 26 };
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
      const normalized = dualAxis ? false : (options.normalize ?? units.size > 1);
      const times = rows.map((r, i) => {
        const t = Date.parse(r.timestamp || r.timestamp_utc);
        return Number.isFinite(t) ? t : i * 900000;
      });
      const t0 = times[0];
      const tSpan = (times[times.length - 1] - t0) || 1;
      const xAt = (i) => pad.l + ((width - pad.l - pad.r) * (times[i] - t0)) / tSpan;

      const bandOpt = options.band && options.band.lowerKey && options.band.upperKey ? options.band : null;
      const computeRange = (targetSpecs, tightFlag, includeBand = false) => {
        const keys = targetSpecs.map((s) => s.key);
        if (includeBand && bandOpt) {
          keys.push(bandOpt.lowerKey, bandOpt.upperKey);
        }
        const vals = rows.flatMap((r) => keys.map((k) => (r[k] == null || r[k] === "" ? NaN : Number(r[k])))).filter(Number.isFinite);
        let lo = vals.length ? Math.min(...vals) : 0;
        let hi = vals.length ? Math.max(...vals) : 1;
        if (lo > 0 && !tightFlag) lo = 0;
        if (Math.abs(hi - lo) < 1e-6) {
          lo -= 1;
          hi += 1;
        } else {
          const margin = (hi - lo) * 0.1;
          hi += margin;
          if (lo < 0 || tightFlag) lo -= margin;
        }
        return [lo, hi];
      };

      const leftSpecs = dualAxis ? specs.filter((s) => s.axis !== "right") : specs;
      const rightSpecs = dualAxis ? specs.filter((s) => s.axis === "right") : [];

      let minY = 0;
      let maxY = 100;
      let minR = 0;
      let maxR = 100;
      let unitLabel = normalized ? "0–100% (归一化)" : (leftSpecs[0]?.unit || specs[0]?.unit || "");
      const rightUnitLabel = dualAxis ? (rightSpecs[0]?.unit || "") : "";
      if (!normalized) {
        [minY, maxY] = computeRange(leftSpecs, Boolean(options.tightY), true);
        if (dualAxis) {
          [minR, maxR] = computeRange(rightSpecs, options.rightTightY !== false, false);
        }
      }

      // 单位角标
      el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, unitLabel);
      if (dualAxis && rightUnitLabel) {
        const rColor = rightSpecs[0]?.color || p.c1;
        el(svg, "text", { x: width - pad.r, y: 14, fill: rColor, "font-size": 11, "text-anchor": "end", "font-weight": 600 }, rightUnitLabel);
      }

      // 水平网格与左右 Y 轴刻度
      const plotW = Math.max(20, width - pad.l - pad.r);
      const plotH = Math.max(24, height - pad.t - pad.b);
      const yTickSteps = plotH < 110 ? 3 : 4;
      const leftDigits = normalized ? 0 : (maxY - minY < 5 ? 2 : 1);
      const rightDigits = maxR - minR < 5 ? 2 : (maxR - minR >= 80 ? 0 : 1);
      for (let i = 0; i <= yTickSteps; i++) {
        const y = pad.t + (plotH * i) / yTickSteps;
        const v = maxY - ((maxY - minY) * i) / yTickSteps;
        el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
        el(svg, "text", { x: pad.l - 7, y: y + 4, fill: p.axis, "font-size": 11, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, leftDigits));
        if (dualAxis) {
          const rv = maxR - ((maxR - minR) * i) / yTickSteps;
          el(svg, "text", { x: width - pad.r + 7, y: y + 4, fill: rightSpecs[0]?.color || p.axis, "font-size": 11, "text-anchor": "start", "font-family": "var(--font-mono)", opacity: 0.9 }, fmtNum(rv, rightDigits));
        }
      }

      // X 轴时间刻度：支持按日(00:00~24:00)、按月(1日~28/29/30/31日)、按年(1月~12月)规范刻度
      const xAxisMode = options.xAxisMode || "auto";
      if (xAxisMode === "day") {
        const dayTicks = width < 380
          ? [{ frac: 0, lbl: "00:00" }, { frac: 0.5, lbl: "12:00" }, { frac: 1, lbl: "24:00" }]
          : [
              { frac: 0, lbl: "00:00" },
              { frac: 0.25, lbl: "06:00" },
              { frac: 0.5, lbl: "12:00" },
              { frac: 0.75, lbl: "18:00" },
              { frac: 1, lbl: "24:00" },
            ];
        dayTicks.forEach(({ frac, lbl }) => {
          const anchor = frac === 0 ? "start" : frac === 1 ? "end" : "middle";
          el(svg, "text", { x: (pad.l + plotW * frac).toFixed(1), y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": anchor, "font-family": "var(--font-mono)" }, lbl);
        });
      } else if (xAxisMode === "year") {
        const tickCount = width < 380 ? 4 : rows.length <= 12 && width >= 440 ? rows.length : 6;
        const tickIdx = [...new Set(Array.from({ length: tickCount }, (_, k) => Math.round(((rows.length - 1) * k) / Math.max(1, tickCount - 1))))];
        tickIdx.forEach((idx) => {
          const anchor = idx === 0 ? "start" : idx === rows.length - 1 ? "end" : "middle";
          el(svg, "text", { x: xAt(idx), y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": anchor, "font-family": "var(--font-mono)" }, formatAxisTime(rows[idx], "year"));
        });
      } else if (xAxisMode === "month") {
        const tickCount = width < 380 ? 4 : 6;
        const tickIdx = [...new Set(Array.from({ length: tickCount }, (_, k) => Math.round(((rows.length - 1) * k) / Math.max(1, tickCount - 1))))];
        tickIdx.forEach((idx) => {
          const anchor = idx === 0 ? "start" : idx === rows.length - 1 ? "end" : "middle";
          el(svg, "text", { x: xAt(idx), y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": anchor, "font-family": "var(--font-mono)" }, formatAxisTime(rows[idx], "month"));
        });
      } else {
        const tickCount = width < 380 ? 3 : 5;
        const tickIdx = [...new Set(Array.from({ length: tickCount }, (_, k) => Math.round(((rows.length - 1) * k) / (tickCount - 1))))];
        tickIdx.forEach((idx) => {
          const anchor = idx === 0 ? "start" : idx === rows.length - 1 ? "end" : "middle";
          el(svg, "text", { x: xAt(idx), y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": anchor, "font-family": "var(--font-mono)" }, fmtShortTime(rows[idx].timestamp || rows[idx].timestamp_utc));
        });
      }

      const colors = [p.c1, p.c2, p.c3, p.c4, p.c5, p.c6];
      const seriesY = [];

      // 若启用 P10–P90 概率置信带，在折线底层绘制半透明分段多边形带与上下包络细虚线
      if (bandOpt && !normalized) {
        const bandColor = bandOpt.color || p.ok;
        const bandSpan = (maxY - minY) || 1;
        const yBand = (v) => pad.t + plotH * (1 - (v - minY) / bandSpan);
        const loVals = rows.map((r) => (r[bandOpt.lowerKey] == null || r[bandOpt.lowerKey] === "" ? null : Number(r[bandOpt.lowerKey])));
        const hiVals = rows.map((r) => (r[bandOpt.upperKey] == null || r[bandOpt.upperKey] === "" ? null : Number(r[bandOpt.upperKey])));
        let segStart = -1;
        for (let i = 0; i <= rows.length; i++) {
          const validPt = i < rows.length && loVals[i] !== null && hiVals[i] !== null && Number.isFinite(loVals[i]) && Number.isFinite(hiVals[i]);
          if (validPt) {
            if (segStart < 0) segStart = i;
          } else if (segStart >= 0) {
            const len = i - segStart;
            if (len >= 2) {
              const upperPts = [];
              const lowerPts = [];
              for (let k = segStart; k < i; k++) {
                const x = xAt(k);
                upperPts.push([x, yBand(hiVals[k])]);
                lowerPts.push([x, yBand(loVals[k])]);
              }
              const polyParts = [
                ...upperPts.map(([x, y], idx2) => `${idx2 === 0 ? "M" : "L"} ${x.toFixed(2)} ${y.toFixed(2)}`),
                ...lowerPts.reverse().map(([x, y]) => `L ${x.toFixed(2)} ${y.toFixed(2)}`),
                "Z",
              ];
              el(svg, "path", {
                d: polyParts.join(" "),
                fill: bandColor,
                "fill-opacity": bandOpt.opacity ?? 0.14,
                style: bandOpt.opacity != null ? "" : "fill-opacity: var(--chart-band-opacity, 0.14)",
                stroke: "none",
              });
              el(svg, "path", { d: buildSeriesPath(upperPts, false), fill: "none", stroke: bandColor, "stroke-width": 1, "stroke-opacity": 0.42, "stroke-dasharray": "3 3" });
              el(svg, "path", { d: buildSeriesPath(lowerPts.reverse(), false), fill: "none", stroke: bandColor, "stroke-width": 1, "stroke-opacity": 0.42, "stroke-dasharray": "3 3" });
            }
            segStart = -1;
          }
        }
      }

      specs.forEach((spec, idx) => {
        const color = spec.color || colors[idx % colors.length];
        const vals = rows.map((r) => (r[spec.key] == null || r[spec.key] === "" ? null : Number(r[spec.key])));
        const finite = vals.filter((v) => v !== null && Number.isFinite(v));
        if (!finite.length) return;
        const isRight = dualAxis && spec.axis === "right";
        const low = normalized ? Math.min(...finite) : (isRight ? minR : minY);
        const high = normalized ? Math.max(...finite) : (isRight ? maxR : maxY);
        const isFlatNorm = normalized && Math.abs(high - low) < 1e-9;
        const span = high - low || 1;
        const yOf = (v) => (isFlatNorm ? pad.t + plotH * 0.5 : pad.t + plotH * (1 - (v - low) / span));
        seriesY.push({ spec, color, vals, yOf });

        const pts = vals.map((v, i) => (v !== null && Number.isFinite(v) ? [xAt(i), yOf(v)] : null));
        const d = buildSeriesPath(pts, smooth);

        if ((specs.length === 1 || spec.area) && d) {
          const gradId = `area-${Math.random().toString(36).slice(2, 8)}`;
          const defs = el(svg, "defs");
          const grad = el(defs, "linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
          el(grad, "stop", { offset: "0%", "stop-color": color, "stop-opacity": "0.20" });
          el(grad, "stop", { offset: "100%", "stop-color": color, "stop-opacity": "0.0" });
          // 按连续有效分段绘制渐隐面积，防止缺失段拉伸断崖
          let segStart = -1;
          for (let i = 0; i <= pts.length; i++) {
            if (i < pts.length && pts[i]) {
              if (segStart < 0) segStart = i;
            } else if (segStart >= 0) {
              const segSlice = pts.slice(segStart, i);
              if (segSlice.length >= 2) {
                const segD = buildSeriesPath(segSlice, smooth);
                const areaD = `${segD} L ${segSlice[segSlice.length - 1][0].toFixed(2)} ${(height - pad.b).toFixed(2)} L ${segSlice[0][0].toFixed(2)} ${(height - pad.b).toFixed(2)} Z`;
                el(svg, "path", { d: areaD, fill: `url(#${gradId})`, stroke: "none" });
              }
              segStart = -1;
            }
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
        const allowAnim = options.animate !== false && !svg.dataset.chartDrawn;
        if (allowAnim && !spec.dashed && typeof lineNode.getTotalLength === "function") {
          try {
            const totalLen = lineNode.getTotalLength();
            if (Number.isFinite(totalLen) && totalLen > 1 && totalLen < 12000) {
              lineNode.style.strokeDasharray = `${totalLen.toFixed(1)}`;
              lineNode.style.strokeDashoffset = `${totalLen.toFixed(1)}`;
              requestAnimationFrame(() => {
                lineNode.style.transition = "stroke-dashoffset 320ms cubic-bezier(0.22, 1, 0.36, 1)";
                lineNode.style.strokeDashoffset = "0";
              });
            }
          } catch (_) { /* 兼容非渲染上下文 */ }
        }

        // 若曲线提前截断（例如当日实时遥测仅到当前时刻），在最后一个有效点绘制发光端珠自然收口
        let lastValidIdx = vals.length - 1;
        while (lastValidIdx >= 0 && (vals[lastValidIdx] === null || !Number.isFinite(vals[lastValidIdx]))) lastValidIdx--;
        if (lastValidIdx >= 0 && (finite.length === 1 || lastValidIdx < vals.length - 2)) {
          el(svg, "circle", { cx: xAt(lastValidIdx), cy: yOf(vals[lastValidIdx]), r: 5.5, fill: color, "fill-opacity": 0.22 });
          el(svg, "circle", { cx: xAt(lastValidIdx), cy: yOf(vals[lastValidIdx]), r: 3.1, fill: color, stroke: p.labelBg, "stroke-width": 1.3 });
        }
      });

      if (!seriesY.length) {
        el(svg, "text", {
          x: pad.l + (width - pad.l - pad.r) / 2,
          y: pad.t + plotH / 2 + 4,
          fill: p.axis,
          "font-size": 12.5,
          "text-anchor": "middle",
        }, options.emptyText || "数据库暂无该时段数据");
        if (readoutEl) readoutEl.textContent = "数据库暂无该时段数据";
        return;
      }

      const marker = el(svg, "line", { x1: xAt(0), x2: xAt(0), y1: pad.t, y2: height - pad.b, stroke: p.crosshair, "stroke-dasharray": "3 3", "stroke-width": 1.2 });
      const dots = seriesY.map((s) => el(svg, "circle", { cx: xAt(0), cy: pad.t, r: 3.8, fill: s.color, stroke: p.labelBg, "stroke-width": 1.6, opacity: 0 }));
      const tipGroup = el(svg, "g", { opacity: 0, "pointer-events": "none" });
      const tipRect = el(tipGroup, "rect", { x: 0, y: 0, width: 170, height: 48, rx: 6, fill: p.labelBg, stroke: p.labelBorder, "stroke-width": 1, "fill-opacity": 0.94 });
      const tipTitle = el(tipGroup, "text", { x: 8, y: 15, fill: p.axis, "font-size": 10.5, "font-family": "var(--font-mono)" }, "");
      const tipRows = seriesY.map((s, idx) => {
        const y = 30 + idx * 15;
        const dot = el(tipGroup, "circle", { cx: 11, cy: y - 3.5, r: 3, fill: s.color });
        const labelTxt = el(tipGroup, "text", { x: 19, y, fill: p.text, "font-size": 11, "font-family": "var(--font-mono)", "text-anchor": "start" }, "");
        const valTxt = el(tipGroup, "text", { x: 161, y, fill: p.text, "font-size": 11, "font-weight": 600, "font-family": "var(--font-mono)", "text-anchor": "end" }, "");
        return { dot, labelTxt, valTxt };
      });
      const tipBandRow = bandOpt
        ? (() => {
            const y = 30 + seriesY.length * 15;
            const sw = el(tipGroup, "rect", { x: 8, y: y - 7.5, width: 6.5, height: 6.5, rx: 1.5, fill: bandOpt.color || p.ok, "fill-opacity": 0.45 });
            const labelTxt = el(tipGroup, "text", { x: 19, y, fill: p.axis, "font-size": 10.5, "font-family": "var(--font-mono)", "text-anchor": "start" }, "");
            const valTxt = el(tipGroup, "text", { x: 161, y, fill: p.axis, "font-size": 10.5, "font-weight": 600, "font-family": "var(--font-mono)", "text-anchor": "end" }, "");
            return { sw, labelTxt, valTxt };
          })()
        : null;
      svg.dataset.chartDrawn = "1";

      let active = 0;
      const updateActive = (i, showTip = false) => {
        active = Math.max(0, Math.min(rows.length - 1, i));
        const cx = xAt(active);
        marker.setAttribute("x1", cx);
        marker.setAttribute("x2", cx);
        let firstVisibleY = pad.t + 12;
        let hasY = false;
        const rowData = [];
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
          const labelStr = String(s.spec.label ?? "");
          const valStr = `${fmtNum(raw, s.spec.digits ?? 2)}${s.spec.unit ? " " + s.spec.unit : ""}`;
          tipRows[idx].labelTxt.textContent = labelStr;
          tipRows[idx].valTxt.textContent = valStr;
          rowData.push({ row: tipRows[idx], labelStr, valStr });
        });
        let hasTipBand = false;
        let bandLabelStr = "";
        let bandValStr = "";
        if (tipBandRow && bandOpt) {
          const lo = rows[active][bandOpt.lowerKey];
          const hi = rows[active][bandOpt.upperKey];
          if (lo != null && hi != null && Number.isFinite(Number(lo)) && Number.isFinite(Number(hi))) {
            const u = bandOpt.unit ? ` ${bandOpt.unit}` : "";
            bandLabelStr = String(bandOpt.label || "P10–P90");
            bandValStr = `${fmtNum(lo, 2)} ~ ${fmtNum(hi, 2)}${u}`;
            tipBandRow.labelTxt.textContent = bandLabelStr;
            tipBandRow.valTxt.textContent = bandValStr;
            tipBandRow.sw.setAttribute("opacity", "1");
            tipBandRow.labelTxt.setAttribute("opacity", "1");
            tipBandRow.valTxt.setAttribute("opacity", "1");
            hasTipBand = true;
          } else {
            tipBandRow.labelTxt.textContent = "";
            tipBandRow.valTxt.textContent = "";
            tipBandRow.sw.setAttribute("opacity", "0");
            tipBandRow.labelTxt.setAttribute("opacity", "0");
            tipBandRow.valTxt.setAttribute("opacity", "0");
          }
        }
        const tsStr = formatReadoutTime(rows[active], xAxisMode);
        if (showTip && seriesY.length) {
          tipTitle.textContent = tsStr;
          const titleW = measureSvgText(tipTitle, tsStr, 10.5, false) + 18;
          const measuredRows = rowData.map((item) => {
            const labelW = measureSvgText(item.row.labelTxt, item.labelStr, 11, false);
            const valW = measureSvgText(item.row.valTxt, item.valStr, 11, true);
            // 色点及左距 19px，名称与数值安全间距 14px，右距 9px
            return { ...item, labelW, valW, naturalW: 19 + labelW + 14 + valW + 9 };
          });
          let bandValW = 0;
          let bandNaturalW = 0;
          if (hasTipBand && tipBandRow) {
            const bLabelW = measureSvgText(tipBandRow.labelTxt, bandLabelStr, 10.5, false);
            bandValW = measureSvgText(tipBandRow.valTxt, bandValStr, 10.5, true);
            bandNaturalW = 19 + bLabelW + 14 + bandValW + 9;
          }
          const naturalW = Math.ceil(Math.max(titleW, bandNaturalW, ...measuredRows.map((r) => r.naturalW)));
          const maxBoxW = Math.max(180, Math.floor(plotW - 12));
          const boxW = Math.min(maxBoxW, Math.max(152, naturalW));
          const boxH = 22 + (seriesY.length + (hasTipBand ? 1 : 0)) * 15;

          // 超宽时仅省略标题与左侧名称，保证右侧数值 100% 完整右对齐可见
          truncateSvgText(tipTitle, tsStr, boxW - 16, 10.5, false);
          const valX = (boxW - 9).toFixed(1);
          measuredRows.forEach((item) => {
            item.row.valTxt.setAttribute("x", valX);
            const availLabelW = boxW - 19 - 9 - item.valW - 12;
            truncateSvgText(item.row.labelTxt, item.labelStr, availLabelW, 11, false);
          });
          if (hasTipBand && tipBandRow) {
            tipBandRow.valTxt.setAttribute("x", valX);
            const availBandW = boxW - 19 - 9 - bandValW - 12;
            truncateSvgText(tipBandRow.labelTxt, bandLabelStr, availBandW, 10.5, false);
          }

          tipRect.setAttribute("width", boxW.toFixed(0));
          tipRect.setAttribute("height", boxH.toFixed(0));
          const { tx, ty } = clampSvgTipPos(cx, boxW, boxH, pad, plotW, plotH, firstVisibleY - boxH / 2, 10);
          tipGroup.setAttribute("transform", `translate(${tx.toFixed(1)}, ${ty.toFixed(1)})`);
          tipGroup.setAttribute("opacity", "1");
        } else {
          tipGroup.setAttribute("opacity", "0");
        }
        if (readoutEl) {
          const parts = specs.map((s) => `${s.label} ${fmtNum(rows[active][s.key], s.digits ?? 2)}${s.unit ? " " + s.unit : ""}`);
          if (bandOpt) {
            const lo = rows[active][bandOpt.lowerKey];
            const hi = rows[active][bandOpt.upperKey];
            if (lo != null && hi != null && Number.isFinite(Number(lo)) && Number.isFinite(Number(hi))) {
              const u = bandOpt.unit ? ` ${bandOpt.unit}` : "";
              parts.push(`${bandOpt.label || "P10–P90"} [${fmtNum(lo, 2)}~${fmtNum(hi, 2)}${u}]`);
            }
          }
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
      // 默认定位到包含最多有效序列值的最后一个时刻，避免读数栏空显“—”
      let defaultIdx = 0;
      let bestCoverage = -1;
      for (let i = 0; i < rows.length; i++) {
        let cov = 0;
        for (const s of seriesY) {
          if (s.vals[i] !== null && Number.isFinite(s.vals[i])) cov++;
        }
        if (cov >= bestCoverage) {
          bestCoverage = cov;
          defaultIdx = i;
        }
      }
      updateActive(defaultIdx, false);
    };

    const init = measureBox(svg, options.width || 920, options.height || 260);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染预测 vs 实测散点图（含 y=x 理想参考线，1:1 容器像素自适应）
   */
  function renderScatterChart(svg, points, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 440, options.height || 230);
      const width = box.width;
      const height = box.height;
      const pad = { l: 48, r: 16, t: 22, b: 26 };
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

      const steps = height < 140 ? 3 : 4;
      for (let i = 0; i <= steps; i++) {
        const v = minV + ((maxV - minV) * i) / steps;
        const y = yOf(v);
        el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
        el(svg, "text", { x: pad.l - 6, y: y + 4, fill: p.axis, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, 1));
      }
      el(svg, "line", { x1: xOf(minV), y1: yOf(minV), x2: xOf(maxV), y2: yOf(maxV), stroke: p.warn, "stroke-dasharray": "4 4", "stroke-width": 1.5 });
      el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, options.title || "预测 vs 实测 (y=x)");

      points.forEach((pt) => {
        if (!Number.isFinite(pt.actual) || !Number.isFinite(pt.predicted)) return;
        const cx = xOf(pt.actual);
        const cy = yOf(pt.predicted);
        el(svg, "circle", { cx, cy, r: 5, fill: p.c1, "fill-opacity": 0.14 });
        const dot = el(svg, "circle", { cx, cy, r: 3, fill: p.c1, "fill-opacity": 0.84, stroke: p.labelBg, "stroke-width": 0.7 });
        el(dot, "title", {}, `实测 ${fmtNum(pt.actual, 2)} / 预测 ${fmtNum(pt.predicted, 2)}`);
      });
    };
    const init = measureBox(svg, options.width || 440, options.height || 230);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染正负残差柱状图（渐变偏差分布可视化，1:1 容器像素自适应）
   */
  function renderResidualBarChart(svg, points, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 440, options.height || 230);
      const width = box.width;
      const height = box.height;
      const pad = { l: 48, r: 14, t: 22, b: 22 };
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

      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: pad.t, y2: pad.t, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: height - pad.b, y2: height - pad.b, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: midY, y2: midY, stroke: p.axis, "stroke-width": 1.1 });
      el(svg, "text", { x: pad.l - 6, y: pad.t + 5, fill: p.axis, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" }, `+${fmtNum(maxAbs, 1)}`);
      el(svg, "text", { x: pad.l - 6, y: height - pad.b, fill: p.axis, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" }, `-${fmtNum(maxAbs, 1)}`);
      el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, options.title || "残差分布 (预测 - 实测)");

      errs.forEach((err, idx) => {
        const h = (Math.abs(err) / maxAbs) * Math.max(4, halfH - 4);
        const x = pad.l + idx * step + (step - barW) / 2;
        const y = err >= 0 ? midY - h : midY;
        const rect = el(svg, "rect", { x, y, width: barW, height: Math.max(1.2, h), fill: err >= 0 ? p.warn : p.c1, "fill-opacity": 0.86, rx: 1.5, class: "chart-anim-bar" });
        el(rect, "title", {}, `偏差 ${err >= 0 ? "+" : ""}${fmtNum(err, 3)}`);
      });
    };
    const init = measureBox(svg, options.width || 440, options.height || 230);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染多模型指标横向条形对比图（1:1 容器像素自适应 + 动态左右留白防截断）
   */
  function renderCompareBars(svg, items, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 520, options.height || 180);
      const width = box.width;
      const height = box.height;
      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      if (!items || !items.length) {
        el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
        return;
      }
      const digits = options.digits ?? 2;
      const unitStr = options.unit ? " " + options.unit : "";
      const valTexts = items.map((it) => `${fmtNum(it.value, digits)}${unitStr}`);
      const fontSize = height / items.length < 18 ? 10.5 : 11.5;
      const maxLblW = Math.max(...items.map((it) => approxTextWidth(it.label, fontSize)));
      const maxValW = Math.max(...valTexts.map((v) => approxTextWidth(v, fontSize)));
      const padL = Math.round(Math.max(44, Math.min(width * 0.44, maxLblW + 16)));
      const padR = Math.round(Math.max(56, Math.min(width * 0.44, maxValW + 16)));
      const pad = { l: padL, r: padR, t: 8, b: 8 };

      const maxV = Math.max(...items.map((it) => Number(it.value || 0)), 1e-6);
      const rowH = Math.max(15, (height - pad.t - pad.b) / items.length);
      const colors = [p.c1, p.c2, p.c3, p.c5, p.accent];
      const trackW = Math.max(40, width - pad.l - pad.r);
      const defs = el(svg, "defs");

      items.forEach((it, idx) => {
        const bh = Math.max(7, Math.min(13, rowH * 0.52));
        const cy = pad.t + idx * rowH + rowH / 2;
        const y = cy - bh / 2;
        const baseCol = it.highlight ? p.ok : colors[idx % colors.length];
        const gid = `cb-${idx}-${Math.random().toString(36).slice(2, 6)}`;
        const lg = el(defs, "linearGradient", { id: gid, x1: "0", y1: "0", x2: "1", y2: "0" });
        el(lg, "stop", { offset: "0%", "stop-color": baseCol, "stop-opacity": "0.52" });
        el(lg, "stop", { offset: "100%", "stop-color": baseCol, "stop-opacity": "0.96" });

        const w = (trackW * Math.max(0, Number(it.value || 0))) / maxV;
        el(svg, "text", { x: pad.l - 10, y: cy + fontSize * 0.35, fill: it.highlight ? p.ok : p.text, "font-size": fontSize, "font-weight": it.highlight ? 700 : 500, "text-anchor": "end" }, it.label);
        el(svg, "rect", { x: pad.l, y, width: trackW, height: bh, rx: bh / 2, fill: p.grid, "fill-opacity": 0.45 });
        const bar = el(svg, "rect", { x: pad.l, y, width: Math.max(4, w), height: bh, rx: bh / 2, fill: `url(#${gid})` });
        el(bar, "title", {}, `${it.label}: ${valTexts[idx]}`);
        if (w > bh) {
          el(svg, "circle", { cx: pad.l + w - bh / 2, cy, r: Math.max(1.8, bh * 0.28), fill: "#ffffff", "fill-opacity": 0.85 });
        }
        el(svg, "text", { x: width - 6, y: cy + fontSize * 0.35, fill: it.highlight ? p.ok : p.text, "font-size": fontSize, "font-weight": it.highlight ? 700 : 500, "text-anchor": "end", "font-family": "var(--font-mono)" }, valTexts[idx]);
      });
    };
    const init = measureBox(svg, options.width || 520, options.height || 180);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染动态全息半圆弧形仪表盘（1:1 容器像素自适应：外圈雷达刻度 + 发光渐变弧 + 端点头灯）
   */
  function renderGauge(svg, value, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 180, options.height || 92);
      const width = box.width;
      const height = box.height;
      const max = options.max || 100;
      const hasVal = value !== null && value !== undefined && value !== "" && Number.isFinite(Number(value));
      const numVal = hasVal ? Math.max(0, Math.min(max, Number(value))) : 0;
      const ratio = hasVal ? numVal / max : 0;
      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

      const cx = width / 2;
      const hasLabel = Boolean(options.label);
      const cy = height - (hasLabel ? 18 : 10);
      const r = Math.max(24, Math.min(width * 0.38, cy - 12));
      const outerR = r + 6;
      const strokeW = Math.max(6, Math.min(9, r * 0.16));
      const arcLen = Math.PI * r;
      const d = `M ${(cx - r).toFixed(1)} ${cy} A ${r} ${r} 0 0 1 ${(cx + r).toFixed(1)} ${cy}`;
      const dOuter = `M ${(cx - outerR).toFixed(1)} ${cy} A ${outerR} ${outerR} 0 0 1 ${(cx + outerR).toFixed(1)} ${cy}`;
      const color = options.color || (ratio >= 0.85 ? p.ok : ratio >= 0.5 ? p.c1 : p.warn);

      const defs = el(svg, "defs");
      const gid = `gg-${Math.random().toString(36).slice(2, 7)}`;
      const lg = el(defs, "linearGradient", { id: gid, x1: "0", y1: "0", x2: "1", y2: "0" });
      el(lg, "stop", { offset: "0%", "stop-color": p.accent, "stop-opacity": "0.82" });
      el(lg, "stop", { offset: "100%", "stop-color": color, "stop-opacity": "1" });

      el(svg, "path", { d: dOuter, fill: "none", stroke: color, "stroke-width": 1.2, "stroke-dasharray": "4 5", opacity: 0.45 });
      el(svg, "path", { d, fill: "none", stroke: p.grid, "stroke-width": strokeW, "stroke-linecap": "round" });
      const glowNode = el(svg, "path", {
        d, fill: "none", stroke: color, "stroke-width": strokeW + 4, "stroke-linecap": "round", opacity: 0.16,
        "stroke-dasharray": `0 ${arcLen.toFixed(1)}`, class: "chart-anim-gauge",
      });
      const arcNode = el(svg, "path", {
        d, fill: "none", stroke: `url(#${gid})`, "stroke-width": strokeW, "stroke-linecap": "round",
        "stroke-dasharray": `0 ${arcLen.toFixed(1)}`, class: "chart-anim-gauge",
      });
      requestAnimationFrame(() => {
        const dash = `${(arcLen * ratio).toFixed(1)} ${arcLen.toFixed(1)}`;
        glowNode.setAttribute("stroke-dasharray", dash);
        arcNode.setAttribute("stroke-dasharray", dash);
      });
      if (hasVal) {
        const theta = Math.PI * (1 - ratio);
        const tipX = cx + r * Math.cos(theta);
        const tipY = cy - r * Math.sin(theta);
        el(svg, "circle", { cx: tipX.toFixed(1), cy: tipY.toFixed(1), r: Math.max(2.6, strokeW * 0.36), fill: "#ffffff", stroke: color, "stroke-width": 1.6 });
      }

      const valSize = Math.max(14, Math.min(18, Math.round(r * 0.34)));
      el(svg, "text", { x: cx, y: cy - Math.max(8, r * 0.2), fill: p.text, "font-size": valSize, "font-weight": 800, "text-anchor": "middle", "font-family": "var(--font-mono)" },
        !hasVal ? "—" : `${fmtNum(numVal, options.digits ?? 1)}${options.unit || "%"}`);
      if (hasLabel) {
        el(svg, "text", { x: cx, y: height - 4, fill: p.axis, "font-size": 11, "text-anchor": "middle" }, options.label);
      }
    };
    const init = measureBox(svg, options.width || 180, options.height || 92);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染环形构成图（1:1 容器像素自适应：带外圈刻度雷达环与右侧动态对齐图例）
   */
  function renderDonut(svg, segments, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 240, options.height || 136);
      const width = box.width;
      const height = box.height;
      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      const total = (segments || []).reduce((s, it) => s + Math.max(0, Number(it.value || 0)), 0);
      const segList = segments || [];
      const r = Math.max(26, Math.min(44, height / 2 - 12, width * 0.20));
      const ringW = Math.max(9, Math.min(13, r * 0.3));
      const circ = 2 * Math.PI * r;
      const colors = [p.c1, p.c2, p.c3, p.c5, p.c4];

      // 根据环径与图例内容实宽整体居中，避免宽面板下环图与数值被拉扯出大片黑洞
      const valTexts = segList.map((seg) => {
        const val = Math.max(0, Number(seg.value || 0));
        return `${fmtNum(val, options.digits ?? 0)}${seg.unit ? " " + seg.unit : ""}`;
      });
      const maxLblW = segList.length ? Math.max(...segList.map((seg) => approxTextWidth(seg.label, 11.5))) : 36;
      const maxValW = valTexts.length ? Math.max(...valTexts.map((v) => approxTextWidth(v, 11.5))) : 36;
      const legGap = 18;
      const legW = Math.min(Math.max(116, 18 + maxLblW + 18 + maxValW), Math.max(110, width - (r * 2 + 44)));
      const contentW = (r + 8) * 2 + legGap + legW;
      const startX = Math.max(10, (width - contentW) / 2);
      const cx = startX + r + 8;
      const cy = height / 2;
      const legX = cx + r + 8 + legGap;
      const valRightX = Math.min(width - 10, legX + legW);

      el(svg, "circle", { cx, cy, r: r + 7, fill: "none", stroke: p.accent, "stroke-width": 1, "stroke-dasharray": "3 5", opacity: 0.4 });
      el(svg, "circle", { cx, cy, r, fill: "none", stroke: p.grid, "stroke-width": ringW });
      let offset = 0;
      const rowStep = Math.max(19, Math.min(25, (height - 20) / Math.max(segList.length, 1)));
      const startY = cy - ((segList.length - 1) * rowStep) / 2 + 4;

      segList.forEach((seg, idx) => {
        const val = Math.max(0, Number(seg.value || 0));
        const len = total > 0 ? (val / total) * circ : 0;
        const color = seg.color || colors[idx % colors.length];
        if (len > 0.5) {
          const arc = el(svg, "circle", {
            cx, cy, r, fill: "none", stroke: color, "stroke-width": ringW,
            "stroke-dasharray": `${Math.max(0.5, len - 1.2).toFixed(1)} ${(circ - Math.max(0.5, len - 1.2)).toFixed(1)}`,
            "stroke-dashoffset": (-offset).toFixed(1),
            transform: `rotate(-90 ${cx} ${cy})`,
            class: "chart-anim-gauge",
          });
          el(arc, "title", {}, `${seg.label}: ${valTexts[idx]} (${total > 0 ? ((val / total) * 100).toFixed(1) : 0}%)`);
        }
        offset += len;
        const ly = startY + idx * rowStep;
        el(svg, "rect", { x: legX, y: ly - 8, width: 9, height: 9, rx: 3, fill: color });
        el(svg, "text", { x: legX + 14, y: ly, fill: p.axis, "font-size": 11.5 }, seg.label);
        el(svg, "text", { x: valRightX, y: ly, fill: p.text, "font-size": 11.5, "font-weight": 600, "text-anchor": "end", "font-family": "var(--font-mono)" }, valTexts[idx]);
      });
      el(svg, "text", { x: cx, y: cy - 1, fill: p.text, "font-size": 14, "font-weight": 800, "text-anchor": "middle", "font-family": "var(--font-mono)" },
        total > 0 ? fmtNum(total, options.digits ?? 0) : "—");
      el(svg, "text", { x: cx, y: cy + 13, fill: p.axis, "font-size": 10.5, "text-anchor": "middle" }, options.centerLabel || "kW");
    };
    const init = measureBox(svg, options.width || 240, options.height || 136);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染分组/堆叠垂直柱状图（1:1 容器像素自适应：渐变柱体 + 顶端高光帽 + 悬停数值）
   */
  function renderColumnChart(svg, categories, seriesList, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 520, options.height || 180);
      const width = box.width;
      const height = box.height;
      const pad = { l: 48, r: 14, t: 22, b: 26 };
      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
      if (!categories || !categories.length || !seriesList || !seriesList.length) {
        el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, options.emptyText || "数据库暂无该时段数据");
        return;
      }
      const hasAnyValue = seriesList.some((s) => (s.values || []).some((v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))));
      if (!hasAnyValue) {
        el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, options.emptyText || "数据库暂无该时段数据");
        return;
      }
      const colors = [p.c1, p.c2, p.c3, p.c5, p.c4];
      const stacked = Boolean(options.stacked);
      let maxV = 1e-6;
      if (stacked) {
        for (let i = 0; i < categories.length; i++) {
          const sum = seriesList.reduce((acc, s) => {
            const raw = s.values[i];
            return acc + (raw == null || raw === "" || !Number.isFinite(Number(raw)) ? 0 : Math.max(0, Number(raw)));
          }, 0);
          if (sum > maxV) maxV = sum;
        }
      } else {
        for (const s of seriesList) {
          for (const v of s.values) {
            if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) > maxV) maxV = Number(v);
          }
        }
      }
      maxV = Math.max(maxV, 1) * 1.12;
      const plotH = Math.max(24, height - pad.t - pad.b);
      const plotW = Math.max(40, width - pad.l - pad.r);
      const yOf = (v) => pad.t + plotH * (1 - Math.max(0, v) / maxV);

      const defs = el(svg, "defs");
      const gradIds = seriesList.map((s, si) => {
        const col = s.color || colors[si % colors.length];
        const gid = `col-${si}-${Math.random().toString(36).slice(2, 6)}`;
        const lg = el(defs, "linearGradient", { id: gid, x1: "0", y1: "0", x2: "0", y2: "1" });
        el(lg, "stop", { offset: "0%", "stop-color": col, "stop-opacity": "0.96" });
        el(lg, "stop", { offset: "100%", "stop-color": col, "stop-opacity": "0.42" });
        return { gid, col };
      });

      if (options.unit) el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, options.unit);
      for (let i = 0; i <= 3; i++) {
        const y = pad.t + (plotH * i) / 3;
        const v = maxV * (1 - i / 3);
        el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
        el(svg, "text", { x: pad.l - 6, y: y + 4, fill: p.axis, "font-size": 11, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, maxV < 10 ? 1 : 0));
      }

      const groupW = plotW / categories.length;
      const maxCatW = Math.max(...categories.map((c) => approxTextWidth(String(c).slice(0, 10), 11))) + 10;
      const labelStep = groupW < maxCatW ? Math.ceil(maxCatW / groupW) : 1;
      categories.forEach((cat, ci) => {
        const gx = pad.l + ci * groupW;
        if (ci % labelStep === 0 || ci === categories.length - 1) {
          el(svg, "text", { x: gx + groupW / 2, y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": "middle" }, String(cat).slice(0, 10));
        }
        if (stacked) {
          const bw = Math.min(30, Math.max(6, groupW * 0.52));
          const bx = gx + (groupW - bw) / 2;
          let acc = 0;
          seriesList.forEach((s, si) => {
            const val = Math.max(0, Number(s.values[ci] || 0));
            const yTop = yOf(acc + val);
            const yBot = yOf(acc);
            acc += val;
            const bar = el(svg, "rect", {
              x: bx, y: yTop, width: bw, height: Math.max(1, yBot - yTop), rx: 2.5,
              fill: `url(#${gradIds[si].gid})`, class: "chart-anim-bar",
            });
            el(bar, "title", {}, `${cat} · ${s.label}: ${fmtNum(val, 2)}${options.unit ? " " + options.unit : ""}`);
          });
        } else {
          const n = seriesList.length;
          const innerW = groupW * 0.72;
          const bw = Math.min(22, Math.max(4, innerW / n - 2));
          const startX = gx + (groupW - bw * n - (n - 1) * 2) / 2;
          seriesList.forEach((s, si) => {
            const raw = s.values[ci];
            if (raw === null || raw === undefined || raw === "" || !Number.isFinite(Number(raw))) return;
            const val = Math.max(0, Number(raw));
            const yTop = yOf(val);
            const barH = Math.max(1.5, height - pad.b - yTop);
            const bx = startX + si * (bw + 2);
            const bar = el(svg, "rect", {
              x: bx, y: yTop, width: bw, height: barH, rx: 2.5,
              fill: `url(#${gradIds[si].gid})`, class: "chart-anim-bar",
            });
            el(bar, "title", {}, `${cat} · ${s.label}: ${fmtNum(val, 2)}${options.unit ? " " + options.unit : ""}`);
            if (barH > 4) {
              el(svg, "rect", { x: bx, y: yTop, width: bw, height: 2, rx: 1, fill: gradIds[si].col });
            }
          });
        }
      });
    };
    const init = measureBox(svg, options.width || 520, options.height || 180);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染支持连续拖拽修改的交互式 SVG 曲线编辑器（连续画笔插值 + 精确/平滑双笔刷 + 原始虚线基线 + 物理限幅）
   */
  function renderEditableSeriesChart(svg, rows, options = {}) {
    if (!svg) return null;
    const p = palette();
    const box = measureBox(svg, options.width || 760, options.height || 215);
    const width = box.width;
    const height = box.height;
    const pad = { l: 54, r: 16, t: 22, b: 26 };
    const valueKey = options.valueKey;
    const digits = options.digits ?? 2;
    const unit = options.unit || "";
    const color = options.color || p.c1;
    const minLimit = options.minVal ?? 0;
    const maxLimit = options.maxVal ?? 1000;
    const baseline = Array.isArray(options.baselineValues)
      ? options.baselineValues.map((v) => (v == null ? null : Number(v)))
      : rows.map((r) => (r[valueKey] == null ? null : Number(r[valueKey])));
    const readoutEl = options.readoutEl || svg.parentElement?.querySelector(".chart-readout");
    let brushMode = options.brushMode || "precise";

    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.style.touchAction = "none";
    svg.style.userSelect = "none";
    svg.style.cursor = "crosshair";

    if (!rows || !rows.length || !valueKey) {
      el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
      if (readoutEl) readoutEl.textContent = "—";
      return null;
    }

    const n = rows.length;
    const plotW = width - pad.l - pad.r;
    const plotH = height - pad.t - pad.b;
    const xAt = (i) => pad.l + (n > 1 ? (plotW * i) / (n - 1) : plotW / 2);

    // 计算稳定 Y 轴范围（固定在一次编辑会话内避免拖拽时坐标轴抖动）
    const initVals = [
      ...rows.map((r) => Number(r[valueKey])),
      ...baseline.map((v) => Number(v)),
    ].filter(Number.isFinite);
    let dataMin = initVals.length ? Math.min(...initVals) : minLimit;
    let dataMax = initVals.length ? Math.max(...initVals) : minLimit + 10;
    if (options.fixedMinY != null) dataMin = options.fixedMinY;
    else if (minLimit >= 0 && dataMin > 0) dataMin = 0;
    if (options.fixedMaxY != null) dataMax = options.fixedMaxY;
    else {
      const span0 = Math.max(1, dataMax - dataMin);
      dataMax = Math.min(maxLimit, dataMax + span0 * 0.28);
      if (minLimit < 0) dataMin = Math.max(minLimit, dataMin - span0 * 0.18);
    }
    if (dataMax <= dataMin) dataMax = dataMin + 10;

    const ySpan = dataMax - dataMin;
    const yOf = (v) => pad.t + plotH * (1 - (v - dataMin) / ySpan);
    const valFromY = (y) => {
      const ratio = 1 - (y - pad.t) / plotH;
      const raw = dataMin + ratio * ySpan;
      const clamped = Math.max(minLimit, Math.min(maxLimit, raw));
      const factor = Math.pow(10, digits);
      return Math.round(clamped * factor) / factor;
    };

    // 网格与坐标轴
    const yTickDigits = ySpan < 3 ? 2 : ySpan < 30 ? 1 : 0;
    el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 10.5 }, unit ? `${options.label || ""} (${unit})` : (options.label || ""));
    for (let i = 0; i <= 4; i++) {
      const y = pad.t + (plotH * i) / 4;
      const v = dataMax - (ySpan * i) / 4;
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
      el(svg, "text", { x: pad.l - 7, y: y + 4, fill: p.axis, "font-size": 10.5, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, yTickDigits));
    }

    const tickIdx = [...new Set([0, Math.floor((n - 1) / 3), Math.floor(((n - 1) * 2) / 3), n - 1])];
    tickIdx.forEach((idx) => {
      const anchor = idx === 0 ? "start" : idx === n - 1 ? "end" : "middle";
      el(svg, "text", { x: xAt(idx), y: height - 8, fill: p.axis, "font-size": 10.5, "text-anchor": anchor, "font-family": "var(--font-mono)" }, fmtShortTime(rows[idx].timestamp || rows[idx].timestamp_utc));
    });

    // 原始基线（柔和虚线，便于随时对比改动幅度）
    let baseD = "";
    baseline.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) return;
      baseD += `${baseD ? "L" : "M"} ${xAt(i).toFixed(2)} ${yOf(v).toFixed(2)} `;
    });
    if (baseD) {
      el(svg, "path", { d: baseD, fill: "none", stroke: p.axis, "stroke-width": 1.3, "stroke-dasharray": "4 4", opacity: 0.65 });
    }

    // 渐变面积 + 可编辑主曲线
    const gradId = `edit-area-${Math.random().toString(36).slice(2, 8)}`;
    const defs = el(svg, "defs");
    const grad = el(defs, "linearGradient", { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" });
    el(grad, "stop", { offset: "0%", "stop-color": color, "stop-opacity": "0.22" });
    el(grad, "stop", { offset: "100%", "stop-color": color, "stop-opacity": "0.01" });

    const areaPath = el(svg, "path", { d: "", fill: `url(#${gradId})`, stroke: "none", "pointer-events": "none" });
    const mainPath = el(svg, "path", { d: "", fill: "none", stroke: color, "stroke-width": 2.3, "stroke-linejoin": "round", "stroke-linecap": "round", "pointer-events": "none" });

    // 控制节点层
    const dotGroup = el(svg, "g", { "pointer-events": "none" });
    const pointDots = [];
    const showAllDots = n <= 96;
    const dotStep = showAllDots ? 1 : Math.ceil(n / 64);
    for (let i = 0; i < n; i++) {
      const c = el(dotGroup, "circle", {
        cx: xAt(i).toFixed(2),
        cy: pad.t,
        r: i % dotStep === 0 ? 2.6 : 0,
        fill: color,
        stroke: p.labelBg,
        "stroke-width": 1.1,
      });
      pointDots.push(c);
    }

    // 悬停/拖拽十字准星与发光手环
    const crossV = el(svg, "line", { x1: pad.l, x2: pad.l, y1: pad.t, y2: height - pad.b, stroke: p.crosshair, "stroke-dasharray": "3 3", "stroke-width": 1.1, opacity: 0, "pointer-events": "none" });
    const activeHalo = el(svg, "circle", { cx: pad.l, cy: pad.t, r: 9, fill: color, opacity: 0, "pointer-events": "none" });
    const activeDot = el(svg, "circle", { cx: pad.l, cy: pad.t, r: 4.4, fill: p.warn, stroke: p.labelBg, "stroke-width": 1.8, opacity: 0, "pointer-events": "none" });

    const tipGroup = el(svg, "g", { opacity: 0, "pointer-events": "none" });
    const tipRect = el(tipGroup, "rect", { x: 0, y: 0, width: 186, height: 40, rx: 6, fill: p.labelBg, stroke: p.labelBorder, "stroke-width": 1, "fill-opacity": 0.95 });
    const tipLine1 = el(tipGroup, "text", { x: 8, y: 15, fill: p.axis, "font-size": 10, "font-family": "var(--font-mono)" }, "");
    const tipLine2 = el(tipGroup, "text", { x: 8, y: 31, fill: p.text, "font-size": 11, "font-weight": 700, "font-family": "var(--font-mono)" }, "");

    function redrawGeometry() {
      let d = "";
      let firstX = null;
      let lastX = null;
      for (let i = 0; i < n; i++) {
        const v = Number(rows[i][valueKey]);
        if (!Number.isFinite(v)) continue;
        const x = xAt(i);
        const y = yOf(v);
        if (firstX === null) firstX = x;
        lastX = x;
        d += `${d ? "L" : "M"} ${x.toFixed(2)} ${y.toFixed(2)} `;
        const changed = baseline[i] != null && Math.abs(v - baseline[i]) > Math.pow(10, -(digits + 1));
        pointDots[i].setAttribute("cy", y.toFixed(2));
        if (changed) {
          pointDots[i].setAttribute("r", "3.4");
          pointDots[i].setAttribute("fill", p.warn);
        } else {
          pointDots[i].setAttribute("r", i % dotStep === 0 ? "2.4" : "0");
          pointDots[i].setAttribute("fill", color);
        }
      }
      mainPath.setAttribute("d", d);
      if (d && firstX !== null && lastX !== null) {
        areaPath.setAttribute("d", `${d} L ${lastX.toFixed(2)} ${(height - pad.b).toFixed(2)} L ${firstX.toFixed(2)} ${(height - pad.b).toFixed(2)} Z`);
      } else {
        areaPath.setAttribute("d", "");
      }
    }

    function updateCursor(idx, showTip) {
      const clampedIdx = Math.max(0, Math.min(n - 1, idx));
      const v = Number(rows[clampedIdx][valueKey]);
      if (!Number.isFinite(v)) return;
      const cx = xAt(clampedIdx);
      const cy = yOf(v);
      crossV.setAttribute("x1", cx);
      crossV.setAttribute("x2", cx);
      crossV.setAttribute("opacity", showTip ? "1" : "0");
      activeHalo.setAttribute("cx", cx);
      activeHalo.setAttribute("cy", cy);
      activeHalo.setAttribute("opacity", showTip ? "0.22" : "0");
      activeDot.setAttribute("cx", cx);
      activeDot.setAttribute("cy", cy);
      activeDot.setAttribute("opacity", showTip ? "1" : "0");

      const tsStr = fmtShortTime(rows[clampedIdx].timestamp || rows[clampedIdx].timestamp_utc);
      const baseV = baseline[clampedIdx];
      const delta = baseV != null && Number.isFinite(baseV) ? v - baseV : 0;
      const deltaStr = Math.abs(delta) > Math.pow(10, -(digits + 1)) ? ` (${delta >= 0 ? "+" : ""}${fmtNum(delta, digits)})` : "";
      const summary = `${tsStr} · ${fmtNum(v, digits)} ${unit}${deltaStr}`;
      if (readoutEl) readoutEl.textContent = summary;

      if (showTip) {
        const l1 = `${tsStr}  [T${clampedIdx + 1}/${n}]`;
        const l2 = `${fmtNum(v, digits)} ${unit}${deltaStr}`;
        tipLine1.textContent = l1;
        tipLine2.textContent = l2;
        const w1 = measureSvgText(tipLine1, l1, 10, false);
        const w2 = measureSvgText(tipLine2, l2, 11, true);
        const naturalW = Math.ceil(Math.max(w1, w2) + 18);
        const maxBoxW = Math.max(150, Math.floor(plotW - 12));
        // 优先保证第 2 行（数值与偏差）完整不被截断且不撑破 tipRect
        const valNeededW = Math.ceil(w2 + 18);
        const effMaxW = Math.max(maxBoxW, Math.min(Math.max(150, Math.floor(plotW - 8)), valNeededW));
        const boxW = Math.min(effMaxW, Math.max(150, naturalW));
        const boxH = 40;
        if (w1 > boxW - 16) {
          truncateSvgText(tipLine1, l1, boxW - 16, 10, false);
        }
        tipRect.setAttribute("width", boxW.toFixed(0));
        tipRect.setAttribute("height", boxH.toFixed(0));
        const { tx, ty } = clampSvgTipPos(cx, boxW, boxH, pad, plotW, plotH, cy - 20, 12);
        tipGroup.setAttribute("transform", `translate(${tx.toFixed(1)}, ${ty.toFixed(1)})`);
        tipGroup.setAttribute("opacity", "1");
      } else {
        tipGroup.setAttribute("opacity", "0");
      }
    }

    function clientToSvg(e) {
      const pt = svg.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const ctm = svg.getScreenCTM();
      if (!ctm) return { x: pad.l, y: pad.t };
      return pt.matrixTransform(ctm.inverse());
    }

    function indexFromX(x) {
      if (n <= 1) return 0;
      const frac = Math.max(0, Math.min(1, (x - pad.l) / plotW));
      return Math.round(frac * (n - 1));
    }

    function applyPointEdit(idx, targetVal, touchedSet) {
      const factor = Math.pow(10, digits);
      const roundClamp = (val) => Math.round(Math.max(minLimit, Math.min(maxLimit, val)) * factor) / factor;
      if (brushMode === "smooth") {
        const radius = 3;
        const sigma = 1.65;
        for (let d = -radius; d <= radius; d++) {
          const j = idx + d;
          if (j < 0 || j >= n) continue;
          const w = Math.exp(-(d * d) / (2 * sigma * sigma));
          const oldV = Number(rows[j][valueKey]);
          const nextV = Number.isFinite(oldV) ? oldV * (1 - w) + targetVal * w : targetVal;
          rows[j][valueKey] = roundClamp(nextV);
          touchedSet.add(j);
        }
      } else {
        rows[idx][valueKey] = roundClamp(targetVal);
        touchedSet.add(idx);
      }
    }

    let dragging = false;
    let lastIdx = null;
    let lastVal = null;
    let dirtyDuringDrag = false;

    const handleDragAt = (e) => {
      const pos = clientToSvg(e);
      const idx = indexFromX(pos.x);
      const val = valFromY(pos.y);
      const touched = new Set();

      if (lastIdx !== null && lastVal !== null && idx !== lastIdx) {
        // 连续画笔线性插值：覆盖鼠标快速滑过的所有中间采样点
        const step = idx > lastIdx ? 1 : -1;
        const dist = Math.abs(idx - lastIdx);
        for (let k = 1; k <= dist; k++) {
          const curIdx = lastIdx + step * k;
          const interpVal = lastVal + ((val - lastVal) * k) / dist;
          applyPointEdit(curIdx, interpVal, touched);
        }
      } else {
        applyPointEdit(idx, val, touched);
      }

      lastIdx = idx;
      lastVal = val;
      dirtyDuringDrag = true;
      redrawGeometry();
      updateCursor(idx, true);
      if (typeof options.onChange === "function") options.onChange([...touched], rows);
    };

    svg.onpointerdown = (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      lastIdx = null;
      lastVal = null;
      dirtyDuringDrag = false;
      try { svg.setPointerCapture(e.pointerId); } catch (_) {}
      handleDragAt(e);
    };

    svg.onpointermove = (e) => {
      if (dragging) {
        handleDragAt(e);
        return;
      }
      const pos = clientToSvg(e);
      updateCursor(indexFromX(pos.x), true);
    };

    const endDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      lastIdx = null;
      lastVal = null;
      try { svg.releasePointerCapture(e.pointerId); } catch (_) {}
      if (dirtyDuringDrag && typeof options.onCommit === "function") options.onCommit(rows);
    };
    svg.onpointerup = endDrag;
    svg.onpointercancel = endDrag;
    svg.onpointerleave = () => {
      if (!dragging) {
        crossV.setAttribute("opacity", "0");
        activeHalo.setAttribute("opacity", "0");
        activeDot.setAttribute("opacity", "0");
        tipGroup.setAttribute("opacity", "0");
      }
    };

    redrawGeometry();
    updateCursor(0, false);

    return {
      refresh: redrawGeometry,
      setBrushMode(mode) { brushMode = mode === "smooth" ? "smooth" : "precise"; },
    };
  }

  /**
   * 渲染南极气象 ↔ 功率物理耦合特征散点图（1:1 容器像素自适应 + 拟合线 + 相关系数 r）
   */
  function renderCouplingScatter(svg, rows, options = {}) {
    if (!svg) return;
    const draw = (forcedW, forcedH) => {
      const p = palette();
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : measureBox(svg, options.width || 460, options.height || 205);
      const width = box.width;
      const height = box.height;
      const pad = { l: 48, r: 16, t: 24, b: 26 };
      const xKey = options.xKey;
      const yKey = options.yKey;
      const xUnit = options.xUnit || "";
      const yUnit = options.yUnit || "";
      const color = options.color || p.c1;

      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${width} ${height}`);

      const pts = (rows || [])
        .filter((r) => r[xKey] != null && r[xKey] !== "" && r[yKey] != null && r[yKey] !== "")
        .map((r) => ({ x: Number(r[xKey]), y: Number(r[yKey]), ts: r.timestamp || r.timestamp_utc }))
        .filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y));

      if (pts.length < 2) {
        el(svg, "text", { x: width / 2, y: height / 2, fill: p.axis, "font-size": 12, "text-anchor": "middle" }, "—");
        return;
      }

      let minX = Math.min(...pts.map((pt) => pt.x));
      let maxX = Math.max(...pts.map((pt) => pt.x));
      let minY = Math.min(...pts.map((pt) => pt.y));
      let maxY = Math.max(...pts.map((pt) => pt.y));
      // 默认按数据真实区间自适应居中缩放，彻底消除“全挤一角、大片死黑”问题
      if (options.zeroBase === true) {
        if (minX > 0) minX = 0;
        if (minY > 0) minY = 0;
      }
      if (Math.abs(maxX - minX) < 1e-6) {
        minX -= 1;
        maxX += 1;
      } else {
        const padX = (maxX - minX) * 0.14;
        minX -= padX;
        maxX += padX;
      }
      if (Math.abs(maxY - minY) < 1e-6) {
        minY -= 1;
        maxY += 1;
      } else {
        const padY = (maxY - minY) * 0.16;
        minY -= padY;
        maxY += padY;
      }

      const plotW = Math.max(40, width - pad.l - pad.r);
      const plotH = Math.max(30, height - pad.t - pad.b);
      const xOf = (v) => pad.l + (plotW * (v - minX)) / (maxX - minX);
      const yOf = (v) => pad.t + plotH * (1 - (v - minY) / (maxY - minY));

      const ySpanS = maxY - minY;
      const xSpanS = maxX - minX;
      const yDigS = ySpanS < 3 ? 2 : ySpanS < 40 ? 1 : 0;
      const xDigS = xSpanS < 3 ? 2 : xSpanS < 40 ? 1 : 0;
      for (let i = 0; i <= 3; i++) {
        const y = pad.t + (plotH * i) / 3;
        const v = maxY - ((maxY - minY) * i) / 3;
        el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: y, y2: y, stroke: p.grid, "stroke-dasharray": "3 4" });
        el(svg, "text", { x: pad.l - 6, y: y + 4, fill: p.axis, "font-size": 11, "text-anchor": "end", "font-family": "var(--font-mono)" }, fmtNum(v, yDigS));
      }
      for (let i = 0; i <= 3; i++) {
        const x = pad.l + (plotW * i) / 3;
        const v = minX + ((maxX - minX) * i) / 3;
        el(svg, "line", { x1: x, x2: x, y1: pad.t, y2: height - pad.b, stroke: p.grid, "stroke-dasharray": "3 4", opacity: 0.65 });
        el(svg, "text", { x, y: height - 7, fill: p.axis, "font-size": 11, "text-anchor": i === 0 ? "start" : i === 3 ? "end" : "middle", "font-family": "var(--font-mono)" }, fmtNum(v, xDigS));
      }

      const meanX = pts.reduce((a, b) => a + b.x, 0) / pts.length;
      const meanY = pts.reduce((a, b) => a + b.y, 0) / pts.length;
      let sxx = 0, syy = 0, sxy = 0;
      pts.forEach((pt) => {
        const dx = pt.x - meanX;
        const dy = pt.y - meanY;
        sxx += dx * dx;
        syy += dy * dy;
        sxy += dx * dy;
      });
      const rVal = sxx > 1e-9 && syy > 1e-9 ? sxy / Math.sqrt(sxx * syy) : 0;
      const slope = sxx > 1e-9 ? sxy / sxx : 0;
      const intercept = meanY - slope * meanX;
      const residuals = pts.map((pt) => pt.y - (slope * pt.x + intercept));
      const sigma = Math.max(ySpanS * 0.06, Math.sqrt(residuals.reduce((a, b) => a + b * b, 0) / Math.max(1, pts.length)));

      // 拟合置信包络带与均值十字基准
      const fx1 = minX + xSpanS * 0.04;
      const fx2 = maxX - xSpanS * 0.04;
      const clampY = (v) => Math.max(minY, Math.min(maxY, v));
      const fy1 = clampY(slope * fx1 + intercept);
      const fy2 = clampY(slope * fx2 + intercept);
      const bandPts = [
        `${xOf(fx1).toFixed(1)},${yOf(clampY(fy1 + sigma)).toFixed(1)}`,
        `${xOf(fx2).toFixed(1)},${yOf(clampY(fy2 + sigma)).toFixed(1)}`,
        `${xOf(fx2).toFixed(1)},${yOf(clampY(fy2 - sigma)).toFixed(1)}`,
        `${xOf(fx1).toFixed(1)},${yOf(clampY(fy1 - sigma)).toFixed(1)}`,
      ].join(" ");
      el(svg, "polygon", { points: bandPts, fill: color, "fill-opacity": 0.11, stroke: "none" });
      el(svg, "line", { x1: xOf(meanX), x2: xOf(meanX), y1: pad.t, y2: height - pad.b, stroke: p.axis, "stroke-dasharray": "2 4", opacity: 0.35 });
      el(svg, "line", { x1: pad.l, x2: width - pad.r, y1: yOf(meanY), y2: yOf(meanY), stroke: p.axis, "stroke-dasharray": "2 4", opacity: 0.35 });

      pts.forEach((pt) => {
        const cx = xOf(pt.x).toFixed(1);
        const cy = yOf(pt.y).toFixed(1);
        el(svg, "circle", { cx, cy, r: 5.2, fill: color, "fill-opacity": 0.14 });
        const dot = el(svg, "circle", { cx, cy, r: 3.1, fill: color, "fill-opacity": 0.82, stroke: p.labelBg, "stroke-width": 0.7 });
        el(dot, "title", {}, `${options.xLabel || xKey} ${fmtNum(pt.x, 2)} ${xUnit} → ${options.yLabel || yKey} ${fmtNum(pt.y, 2)} ${yUnit}`);
      });

      el(svg, "line", {
        x1: xOf(fx1).toFixed(1), y1: yOf(fy1).toFixed(1),
        x2: xOf(fx2).toFixed(1), y2: yOf(fy2).toFixed(1),
        stroke: p.warn, "stroke-width": 1.9, "stroke-dasharray": "5 3",
      });

      el(svg, "text", { x: pad.l, y: 14, fill: p.axis, "font-size": 11 }, `${options.yLabel || yKey} (${yUnit}) vs ${options.xLabel || xKey} (${xUnit})`);
      const badgeTxt = `r = ${rVal >= 0 ? "+" : ""}${rVal.toFixed(2)}`;
      el(svg, "rect", { x: width - pad.r - 78, y: 3, width: 78, height: 18, rx: 4, fill: p.labelBg, stroke: p.labelBorder, "stroke-width": 0.9 });
      el(svg, "text", { x: width - pad.r - 39, y: 15.5, fill: Math.abs(rVal) >= 0.5 ? p.ok : p.warn, "font-size": 11, "font-weight": 700, "text-anchor": "middle", "font-family": "var(--font-mono)" }, badgeTxt);
    };
    const init = measureBox(svg, options.width || 460, options.height || 205);
    draw(init.width, init.height);
    bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /**
   * 渲染迷你卡片内嵌走势曲线（平滑曲线 + 柔和渐隐面积；零波动时呈现克制基线态）
   */
  function sparklineSvg(values, colorVar = "var(--chart-c1)") {
    const nums = (values || []).map(Number).filter(Number.isFinite);
    if (nums.length < 2) return `<svg class="mini-spark" viewBox="0 0 120 26"></svg>`;
    const min = Math.min(...nums);
    const max = Math.max(...nums);
    const span = max - min;
    if (span < 1e-6) {
      return `<svg class="mini-spark" viewBox="0 0 120 26" preserveAspectRatio="none"><line x1="2" y1="14" x2="116" y2="14" stroke="${colorVar}" stroke-opacity="0.45" stroke-width="1.3" stroke-dasharray="4 4"/><circle cx="116" cy="14" r="2.2" fill="${colorVar}" fill-opacity="0.75"/></svg>`;
    }
    const coords = nums.map((v, i) => [
      Number(((i / (nums.length - 1)) * 114 + 3).toFixed(1)),
      Number((22 - ((v - min) / span) * 17).toFixed(1)),
    ]);
    const pathD = buildSeriesPath(coords, true);
    const last = coords[coords.length - 1];
    const areaD = `${pathD} L ${last[0]},25 L ${coords[0][0]},25 Z`;
    return `<svg class="mini-spark" viewBox="0 0 120 26" preserveAspectRatio="none"><path fill="${colorVar}" fill-opacity="0.14" d="${areaD}"/><path fill="none" stroke="${colorVar}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" d="${pathD}"/><circle cx="${last[0]}" cy="${last[1]}" r="2.3" fill="${colorVar}"/></svg>`;
  }

  window.ForecastCharts = {
    palette,
    measureBox,
    bindAutoRedraw,
    renderLineChart,
    renderEditableSeriesChart,
    renderScatterChart,
    renderCouplingScatter,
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
