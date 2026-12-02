/* 点位定义 (/points)、模型训练 (/training)、算法启动 (/launch) 三大独立解耦模块
 * 严格遵循单页单一主题、模块零互调、三域硬隔离：
 * - 气象预测域：绝不出现风光/负荷装机与功率指标
 * - 新能源/负荷预测域：气象仅作为输入条件点位编号呈现
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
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
    { id: "nonlinear_boost", name: "分段非线性增强" },
    { id: "gbdt_tree", name: "梯度提升树 (GBDT)" },
  ];

  const TARGETS_LABEL_BY_DOMAIN = {
    weather: "风速 / 气温 / 辐射",
    renewable: "光伏 / 风电",
    load: "系统负荷",
  };

  /* 计算两点间球面距离（米） */
  function geoDistanceMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * 渲染「南极秦岭站 · 恩克斯堡岛」高精度交互坐标地图（离线自绘 SVG，与上方点位表双向联动）
   */
  function renderPolarPointsMap(svg, points, options = {}) {
    if (!svg) return;
    const { domain, selectedId, onSelectPoint, onPickCoord, coordReadoutEl } = options;
    const BASE_LAT = -74.9369;
    const BASE_LON = 163.7145;
    const COS_LAT = Math.cos((BASE_LAT * Math.PI) / 180); // ~0.260

    // 计算覆盖当前点位与恩克斯堡岛站区的自适应经纬边界
    const validPts = (points || []).filter((pt) => Number.isFinite(Number(pt.lat)) && Number.isFinite(Number(pt.lon)));
    const allLats = [BASE_LAT, -74.9302, -74.9396, ...validPts.map((pt) => Number(pt.lat))];
    const allLons = [BASE_LON, 163.7082, 163.7262, ...validPts.map((pt) => Number(pt.lon))];
    const minLatRaw = Math.min(...allLats);
    const maxLatRaw = Math.max(...allLats);
    const minLonRaw = Math.min(...allLons);
    const maxLonRaw = Math.max(...allLons);
    const latPad = Math.max(0.0018, (maxLatRaw - minLatRaw) * 0.24);
    const lonPad = Math.max(0.0042, (maxLonRaw - minLonRaw) * 0.24);
    const minLat = minLatRaw - latPad;
    const maxLat = maxLatRaw + latPad;
    const minLon = minLonRaw - lonPad;
    const maxLon = maxLonRaw + lonPad;

    const domainColor = domain === "weather" ? "var(--chart-c1)" : domain === "load" ? "var(--warn)" : "var(--ok)";

    const draw = (forcedW, forcedH) => {
      const box = forcedW && forcedH ? { width: forcedW, height: forcedH } : C().measureBox(svg, 980, 420);
      const W = Math.max(320, box.width);
      const H = Math.max(220, box.height);
      const pad = { l: 58, r: 22, t: 20, b: 28 };
      const plotW = W - pad.l - pad.r;
      const plotH = H - pad.t - pad.b;

      // 保持真实东西/南北米制等比投影
      const metersW = (maxLon - minLon) * 111320 * COS_LAT;
      const metersH = (maxLat - minLat) * 111320;
      const scale = Math.min(plotW / Math.max(1, metersW), plotH / Math.max(1, metersH));
      const midLat = (minLat + maxLat) / 2;
      const midLon = (minLon + maxLon) / 2;
      const cx0 = pad.l + plotW / 2;
      const cy0 = pad.t + plotH / 2;

      const proj = (lat, lon) => [
        cx0 + (lon - midLon) * 111320 * COS_LAT * scale,
        cy0 - (lat - midLat) * 111320 * scale,
      ];
      const unproj = (x, y) => ({
        lat: midLat - (y - cy0) / (111320 * scale),
        lon: midLon + (x - cx0) / (111320 * COS_LAT * scale),
      });

      const NS = "http://www.w3.org/2000/svg";
      const add = (parent, tag, attrs = {}, text) => {
        const node = document.createElementNS(NS, tag);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        if (text !== undefined) node.textContent = String(text);
        parent.append(node);
        return node;
      };

      svg.replaceChildren();
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

      const defs = add(svg, "defs");
      // 罗斯海极地海冰渐变底色
      const seaGrad = add(defs, "linearGradient", { id: "polarSeaGrad", x1: "0", y1: "0", x2: "1", y2: "1" });
      add(seaGrad, "stop", { offset: "0%", "stop-color": "var(--bg-subtle)", "stop-opacity": "0.95" });
      add(seaGrad, "stop", { offset: "100%", "stop-color": "var(--bg-canvas)", "stop-opacity": "0.98" });

      const landGrad = add(defs, "linearGradient", { id: "inexpressibleLand", x1: "0", y1: "0", x2: "0.9", y2: "1" });
      add(landGrad, "stop", { offset: "0%", "stop-color": "var(--chart-c1)", "stop-opacity": "0.14" });
      add(landGrad, "stop", { offset: "100%", "stop-color": "var(--accent)", "stop-opacity": "0.05" });

      const clipId = "polarMapClip";
      const cp = add(defs, "clipPath", { id: clipId });
      add(cp, "rect", { x: pad.l, y: pad.t, width: plotW, height: plotH, rx: 6 });

      // 1. 地图底框
      add(svg, "rect", { x: pad.l, y: pad.t, width: plotW, height: plotH, rx: 6, fill: "url(#polarSeaGrad)", stroke: "var(--border-strong)", "stroke-width": 1 });

      const mapLayer = add(svg, "g", { "clip-path": `url(#${clipId})` });

      // 2. 恩克斯堡岛地形岸线轮廓与基岩等高线（以真实地理经纬度绘制）
      const islandGeo = [
        [-74.9278, 163.7025], [-74.9282, 163.7195], [-74.9296, 163.7268],
        [-74.9318, 163.7282], [-74.9344, 163.7250], [-74.9364, 163.7204],
        [-74.9384, 163.7186], [-74.9408, 163.7142], [-74.9416, 163.7040],
        [-74.9352, 163.7010],
      ];
      const ridgeGeo = [
        [-74.9295, 163.7080], [-74.9304, 163.7218], [-74.9324, 163.7242],
        [-74.9355, 163.7185], [-74.9388, 163.7145], [-74.9385, 163.7072],
      ];
      const highRidgeGeo = [
        [-74.9302, 163.7152], [-74.9312, 163.7232], [-74.9332, 163.7212], [-74.9325, 163.7148],
      ];
      const polyStr = (arr) => arr.map(([la, lo]) => proj(la, lo).map((v) => v.toFixed(1)).join(",")).join(" ");
      add(mapLayer, "polygon", { points: polyStr(islandGeo), fill: "url(#inexpressibleLand)", stroke: "var(--chart-c1)", "stroke-opacity": 0.42, "stroke-width": 1.3 });
      add(mapLayer, "polygon", { points: polyStr(ridgeGeo), fill: "var(--accent)", "fill-opacity": 0.05, stroke: "var(--chart-c1)", "stroke-opacity": 0.24, "stroke-dasharray": "4 4", "stroke-width": 1 });
      add(mapLayer, "polygon", { points: polyStr(highRidgeGeo), fill: "var(--chart-c1)", "fill-opacity": 0.07, stroke: "var(--chart-c1)", "stroke-opacity": 0.3, "stroke-width": 0.9 });

      // 地理标注（恩克斯堡岛北坡 / 秦岭站区 / 罗斯海·特拉诺瓦湾）
      const [lx1, ly1] = proj(-74.9315, 163.7175);
      add(mapLayer, "text", { x: lx1, y: ly1, fill: "var(--text-tertiary)", "font-size": 10.5, "letter-spacing": "0.14em", opacity: 0.72 }, "恩克斯堡岛北坡脊");
      const [lx2, ly2] = proj(-74.9362, 163.7248);
      add(mapLayer, "text", { x: lx2, y: ly2, fill: "var(--chart-c1)", "font-size": 10.5, "letter-spacing": "0.14em", opacity: 0.55 }, "罗斯海 · 特拉诺瓦湾");

      // 3. 经纬度刻度网格
      const latSteps = 4;
      for (let i = 0; i <= latSteps; i++) {
        const la = minLat + ((maxLat - minLat) * i) / latSteps;
        const [, y] = proj(la, midLon);
        if (y >= pad.t + 6 && y <= H - pad.b - 6) {
          add(mapLayer, "line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y, stroke: "var(--chart-grid)", "stroke-dasharray": "3 5", opacity: 0.7 });
          add(svg, "text", { x: pad.l - 6, y: y + 3.5, fill: "var(--chart-axis)", "font-size": 10, "text-anchor": "end", "font-family": "var(--font-mono)" }, `${Math.abs(la).toFixed(3)}°S`);
        }
      }
      const lonSteps = Math.max(3, Math.min(4, Math.floor(plotW / 210)));
      for (let i = 0; i <= lonSteps; i++) {
        const lo = minLon + ((maxLon - minLon) * i) / lonSteps;
        const [x] = proj(midLat, lo);
        if (x >= pad.l + 28 && x <= W - pad.r - 28) {
          add(mapLayer, "line", { x1: x, x2: x, y1: pad.t, y2: H - pad.b, stroke: "var(--chart-grid)", "stroke-dasharray": "3 5", opacity: 0.7 });
          add(svg, "text", { x, y: H - 9, fill: "var(--chart-axis)", "font-size": 10, "text-anchor": "middle", "font-family": "var(--font-mono)" }, `${lo.toFixed(3)}°E`);
        }
      }

      // 秦岭站主建筑群十字参考坐标
      const [bx, by] = proj(BASE_LAT, BASE_LON);
      add(mapLayer, "circle", { cx: bx, cy: by, r: 32, fill: "none", stroke: "var(--accent)", "stroke-opacity": 0.16, "stroke-dasharray": "3 4" });
      add(mapLayer, "line", { x1: bx - 7, x2: bx + 7, y1: by, y2: by, stroke: "var(--text-tertiary)", "stroke-width": 1, opacity: 0.65 });
      add(mapLayer, "line", { x1: bx, x2: bx, y1: by - 7, y2: by + 7, stroke: "var(--text-tertiary)", "stroke-width": 1, opacity: 0.65 });

      // 若当前域有多个点位，用极细连线示意站区联络拓扑
      if (validPts.length >= 2) {
        const anchorPt = validPts.find((p) => p.scope_level === "grid") || validPts[0];
        const [ax, ay] = proj(Number(anchorPt.lat), Number(anchorPt.lon));
        validPts.forEach((pt) => {
          if (pt.id === anchorPt.id) return;
          const [px, py] = proj(Number(pt.lat), Number(pt.lon));
          add(mapLayer, "line", { x1: ax, y1: ay, x2: px, y2: py, stroke: domainColor, "stroke-opacity": 0.25, "stroke-width": 1.2, "stroke-dasharray": "4 4" });
        });
      }

      // 4. 标绘当前域全部点位（带 16 槽矩形碰撞求解器 + 雷达引导线，保证零重叠、零截断）
      const estWidth = (txt, fs) => {
        let u = 0;
        for (const ch of String(txt || "")) u += ch.charCodeAt(0) > 127 ? 1.05 : 0.62;
        return u * fs;
      };
      const pinCoords = validPts.map((pt) => {
        const [px, py] = proj(Number(pt.lat), Number(pt.lon));
        return { pt, px, py };
      });
      const placedRects = [];
      const rectsOverlap = (a, b, gap = 8) =>
        !(a.x + a.w + gap <= b.x || b.x + b.w + gap <= a.x || a.y + a.h + gap <= b.y || b.y + b.h + gap <= a.y);

      // 先画底层所有点位标记，再画顶层标注与引导线（避免标记压住气泡）
      const leaderLayer = add(mapLayer, "g");
      const pinLayer = add(mapLayer, "g");
      const labelLayer = add(mapLayer, "g");

      const orderedPins = [...pinCoords].sort((a, b) => (a.pt.id === selectedId ? -1 : b.pt.id === selectedId ? 1 : a.py - b.py));
      orderedPins.forEach(({ pt, px, py }) => {
        const isSel = pt.id === selectedId;
        const g = add(pinLayer, "g", { class: `polar-map-pin ${isSel ? "is-selected" : ""}`, "data-map-pt": pt.id, style: "cursor:pointer" });

        if (isSel) {
          add(g, "circle", { cx: px, cy: py, r: 19, fill: domainColor, "fill-opacity": 0.14, class: "polar-pin-pulse" });
          add(g, "circle", { cx: px, cy: py, r: 12, fill: "none", stroke: domainColor, "stroke-width": 1.5, "stroke-dasharray": "4 3" });
        } else {
          add(g, "circle", { cx: px, cy: py, r: 11, fill: domainColor, "fill-opacity": 0.10 });
        }

        if (domain === "weather") {
          const d = `M ${px} ${py - 7} L ${px + 6.5} ${py} L ${px} ${py + 7} L ${px - 6.5} ${py} Z`;
          add(g, "path", { d, fill: domainColor, stroke: "var(--bg-canvas)", "stroke-width": 1.6 });
        } else {
          add(g, "circle", { cx: px, cy: py, r: isSel ? 6.5 : 5.5, fill: domainColor, stroke: "var(--bg-canvas)", "stroke-width": 1.8 });
        }
        if (!pt.enabled) {
          add(g, "circle", { cx: px, cy: py, r: 8.5, fill: "none", stroke: "var(--danger)", "stroke-width": 1.4 });
        }

        const titleTxt = `${pt.id} · ${pt.name}`;
        const subTag =
          domain === "weather"
            ? `${Math.abs(Number(pt.lat)).toFixed(4)}°S · ${Number(pt.lon).toFixed(4)}°E`
            : domain === "renewable"
            ? `风 ${num(pt.wind, 0)} / 光 ${num(pt.pv, 0)} kW`
            : `额定 ${num(pt.load_capacity_kw, 0)} kW`;

        const lblW = Math.ceil(Math.max(132, estWidth(titleTxt, 11), estWidth(subTag, 9.8)) + 18);
        const lblH = 34;

        // 16 方位候选偏移（近距 8 方位 + 远距 8 方位）
        const candidates = [
          [18, -lblH - 8],
          [18, 10],
          [-lblW - 18, -lblH - 8],
          [-lblW - 18, 10],
          [22, -lblH / 2],
          [-lblW - 22, -lblH / 2],
          [-lblW / 2, -lblH - 18],
          [-lblW / 2, 18],
          [44, -lblH - 28],
          [44, 30],
          [-lblW - 44, -lblH - 28],
          [-lblW - 44, 30],
          [72, -lblH / 2 - 42],
          [72, 46],
          [-lblW - 72, -lblH / 2 - 42],
          [-lblW - 72, 46],
        ];

        const minBoxX = pad.l + 8;
        const maxBoxX = W - pad.r - lblW - 8;
        const minBoxY = pad.t + 8;
        const maxBoxY = H - pad.b - lblH - 8;
        let bestRect = null;
        let bestScore = Infinity;

        for (const [dx, dy] of candidates) {
          const rx = Math.max(minBoxX, Math.min(maxBoxX, px + dx));
          const ry = Math.max(minBoxY, Math.min(maxBoxY, py + dy));
          const rect = { x: rx, y: ry, w: lblW, h: lblH };
          let score = Math.hypot(rx + lblW / 2 - px, ry + lblH / 2 - py) * 0.01;
          for (const prev of placedRects) {
            if (rectsOverlap(rect, prev, 8)) score += 10000;
          }
          for (const other of pinCoords) {
            const pBox = { x: other.px - 10, y: other.py - 10, w: 20, h: 20 };
            if (rectsOverlap(rect, pBox, 4)) score += 4000;
          }
          if (score < bestScore) {
            bestScore = score;
            bestRect = rect;
            if (score < 100) break;
          }
        }
        placedRects.push(bestRect);

        // 连接点位中心与标注框最近边的细引导线
        const anchorX = bestRect.x + bestRect.w < px ? bestRect.x + bestRect.w : bestRect.x > px ? bestRect.x : Math.max(bestRect.x + 8, Math.min(bestRect.x + bestRect.w - 8, px));
        const anchorY = bestRect.y + bestRect.h < py ? bestRect.y + bestRect.h : bestRect.y > py ? bestRect.y : bestRect.y + bestRect.h / 2;
        add(leaderLayer, "line", {
          x1: px.toFixed(1), y1: py.toFixed(1), x2: anchorX.toFixed(1), y2: anchorY.toFixed(1),
          stroke: isSel ? domainColor : "var(--border-strong)", "stroke-width": isSel ? 1.3 : 1, "stroke-opacity": isSel ? 0.85 : 0.65,
        });

        const lg = add(labelLayer, "g", {
          transform: `translate(${bestRect.x.toFixed(1)}, ${bestRect.y.toFixed(1)})`,
          "data-map-pt": pt.id,
          style: "cursor:pointer",
        });
        add(lg, "rect", {
          x: 0, y: 0, width: lblW, height: lblH, rx: 6,
          fill: "var(--chart-label-bg)", "fill-opacity": isSel ? 0.96 : 0.88,
          stroke: isSel ? domainColor : "var(--border-strong)", "stroke-width": isSel ? 1.4 : 0.9,
        });
        add(lg, "text", { x: 9, y: 14, fill: isSel ? domainColor : "var(--text-primary)", "font-size": 11, "font-weight": 700 }, titleTxt);
        add(lg, "text", { x: 9, y: 27, fill: "var(--text-secondary)", "font-size": 9.8, "font-family": "var(--font-mono)" }, subTag);

        const handleClick = (ev) => {
          ev.stopPropagation();
          onSelectPoint?.(pt.id);
        };
        g.addEventListener("click", handleClick);
        lg.addEventListener("click", handleClick);
      });

      // 5. 指北针与动态比例尺
      const compX = W - pad.r - 26;
      const compY = pad.t + 26;
      add(svg, "circle", { cx: compX, cy: compY, r: 16, fill: "var(--chart-label-bg)", "fill-opacity": 0.78, stroke: "var(--border-strong)", "stroke-width": 0.9 });
      add(svg, "path", { d: `M ${compX} ${compY - 10} L ${compX + 3.5} ${compY + 2} L ${compX} ${compY - 1} L ${compX - 3.5} ${compY + 2} Z`, fill: "var(--accent)" });
      add(svg, "text", { x: compX, y: compY + 12, fill: "var(--text-secondary)", "font-size": 9, "font-weight": 700, "text-anchor": "middle", "font-family": "var(--font-mono)" }, "N");

      // 比例尺（自适应 100m / 200m / 500m）
      const targetPx = 92;
      const rawMeters = targetPx / Math.max(scale, 1e-6);
      const niceMeters = rawMeters >= 400 ? 500 : rawMeters >= 180 ? 200 : 100;
      const barPx = niceMeters * scale;
      const sbX = pad.l + 14;
      const sbY = H - pad.b - 14;
      add(svg, "rect", { x: sbX - 6, y: sbY - 16, width: barPx + 14, height: 22, rx: 4, fill: "var(--chart-label-bg)", "fill-opacity": 0.76, stroke: "var(--border-color)", "stroke-width": 0.8 });
      add(svg, "path", { d: `M ${sbX} ${sbY - 4} L ${sbX} ${sbY} L ${(sbX + barPx).toFixed(1)} ${sbY} L ${(sbX + barPx).toFixed(1)} ${sbY - 4}`, fill: "none", stroke: "var(--text-primary)", "stroke-width": 1.4 });
      add(svg, "text", { x: sbX + barPx / 2, y: sbY - 5, fill: "var(--text-secondary)", "font-size": 9.5, "text-anchor": "middle", "font-family": "var(--font-mono)" }, `${niceMeters} m`);

      // 6. 鼠标悬停坐标实时读数 & 点击空白取点新增
      svg.onpointermove = (e) => {
        const ptSvg = svg.createSVGPoint();
        ptSvg.x = e.clientX;
        ptSvg.y = e.clientY;
        const ctm = svg.getScreenCTM();
        if (!ctm || !coordReadoutEl) return;
        const pLocal = ptSvg.matrixTransform(ctm.inverse());
        if (pLocal.x < pad.l || pLocal.x > W - pad.r || pLocal.y < pad.t || pLocal.y > H - pad.b) return;
        const geo = unproj(pLocal.x, pLocal.y);
        coordReadoutEl.textContent = `${Math.abs(geo.lat).toFixed(4)}°S, ${geo.lon.toFixed(4)}°E`;
      };
      svg.onclick = (e) => {
        if (e.target.closest?.("[data-map-pt]")) return;
        const ptSvg = svg.createSVGPoint();
        ptSvg.x = e.clientX;
        ptSvg.y = e.clientY;
        const ctm = svg.getScreenCTM();
        if (!ctm || !onPickCoord) return;
        const pLocal = ptSvg.matrixTransform(ctm.inverse());
        if (pLocal.x < pad.l || pLocal.x > W - pad.r || pLocal.y < pad.t || pLocal.y > H - pad.b) return;
        const geo = unproj(pLocal.x, pLocal.y);
        onPickCoord({ lat: Number(geo.lat.toFixed(4)), lon: Number(geo.lon.toFixed(4)) });
      };
    };

    const init = C().measureBox(svg, 980, 420);
    draw(init.width, init.height);
    C().bindAutoRedraw(svg, draw, init.width, init.height);
  }

  /* ==================== 公共两级分类点位树（供预测点 / 模型训练复用） ==================== */
  function getScopeGroupDefs(domain) {
    if (domain === "weather") {
      return [{ id: "all", label: "气象预测站点", scope: "grid", dot: "grid" }];
    }
    if (domain === "renewable") {
      return [
        { id: "grid", label: "全网（网）", scope: "grid", dot: "grid" },
        { id: "group", label: "场群（群）", scope: "group", dot: "group" },
        { id: "unit", label: "单机（机）", scope: "unit", dot: "unit" },
      ];
    }
    return [
      { id: "grid", label: "全站负荷（网）", scope: "grid", dot: "grid" },
      { id: "group", label: "分区负荷（群）", scope: "group", dot: "group" },
      { id: "unit", label: "单体负荷（机）", scope: "unit", dot: "unit" },
    ];
  }

  /**
   * 渲染标准两级点位分类树（第 1 级为网/群/机类型，第 2 级为平级点位，名称完整展示）
   * 支持三种交互模式：editable（预测点增删改）、单选（训练/监视/统计/评价）、checkable（算法启动多选）
   * @param {Object} options 配置项
   * @returns {string} HTML 字符串
   */
  function buildDomainPointTreeHtml({ domain, points, selectedId = null, checkedIds = null, keyword = "", editable = false, checkable = false, metaFormatter = null }) {
    const scopeGroupDefs = getScopeGroupDefs(domain);
    const needle = String(keyword || "").trim().toLowerCase();
    const checkedSet = checkedIds instanceof Set ? checkedIds : new Set(Array.isArray(checkedIds) ? checkedIds : []);
    const filtered = (points || []).filter((p) => {
      if (!needle) return true;
      return (
        String(p.id || "").toLowerCase().includes(needle) ||
        String(p.name || "").toLowerCase().includes(needle) ||
        String(p.samp_point_id || "").toLowerCase().includes(needle)
      );
    });
    if (!filtered.length) return `<div class="empty-cell">无匹配点位</div>`;

    const defaultMetaText = (p) => {
      if (domain === "weather") return `${p.id} · ${Math.abs(Number(p.lat || 0)).toFixed(3)}°S, ${Number(p.lon || 0).toFixed(3)}°E`;
      if (domain === "renewable") return `${p.id} · 风 ${num(p.wind, 0)} / 光 ${num(p.pv, 0)} kW`;
      return `${p.id} · ${num(p.load_capacity_kw, 0)} kW`;
    };
    const getMeta = typeof metaFormatter === "function" ? metaFormatter : defaultMetaText;

    const renderPointItem = (node, idx, total) => {
      const isSel = checkable ? checkedSet.has(node.id) : node.id === selectedId;
      const scopeCls = domain === "weather" ? "grid" : (node.scope_level || "grid");
      const isLast = idx === total - 1;
      const opsHtml = editable
        ? `<span class="pt-tree-ops">
            <button type="button" class="pt-tree-op" data-edit-pt="${esc(node.id)}" title="编辑 ${esc(node.id)}">✎</button>
            <button type="button" class="pt-tree-op danger" data-del-pt="${esc(node.id)}" title="删除 ${esc(node.id)}">×</button>
          </span>`
        : "";
      const cbHtml = checkable
        ? `<input type="checkbox" class="pt-tree-cb" data-tree-cb="${esc(node.id)}" ${isSel ? "checked" : ""} ${node.enabled === false ? "disabled" : ""}>`
        : "";
      return `
        <div class="pt-tree-leaf ${isLast ? "is-last" : ""}" role="treeitem" aria-selected="${isSel ? "true" : "false"}">
          <div class="pt-tree-row ${checkable ? "is-checkable" : ""} ${isSel ? "is-selected" : ""} ${node.enabled === false ? "is-disabled" : ""}" data-tree-pt="${esc(node.id)}">
            <div class="pt-tree-line1">
              ${cbHtml}
              <span class="pt-tree-dot scope-${esc(scopeCls)}"></span>
              <span class="pt-tree-name">${esc(node.name)}</span>
            </div>
            <div class="pt-tree-line2">
              <small class="pt-tree-meta">${esc(getMeta(node))}</small>
              ${opsHtml}
            </div>
          </div>
        </div>
      `;
    };

    return `<div class="pt-tree-root" role="tree">${scopeGroupDefs
      .map((grp) => {
        const items =
          domain === "weather"
            ? filtered
            : filtered.filter((p) => (p.scope_level || "grid") === grp.id);
        if (needle && !items.length) return "";
        const enabledItems = items.filter((n) => n.enabled !== false);
        const pickedInGrp = enabledItems.filter((n) => checkedSet.has(n.id)).length;
        const grpCbHtml = checkable
          ? `<input type="checkbox" class="pt-tree-cb" data-tree-grp-cb="${esc(grp.id)}" ${enabledItems.length > 0 && pickedInGrp === enabledItems.length ? "checked" : ""} ${enabledItems.length === 0 ? "disabled" : ""}>`
          : "";
        const grpAddHtml = editable
          ? `<button type="button" class="pt-tree-op pt-grp-add" data-tree-add-scope="${esc(grp.scope)}" title="新增${esc(grp.label)}点位">＋</button>`
          : "";
        return `
          <details class="pt-tree-group" open role="treeitem" aria-expanded="true">
            <summary class="pt-tree-group-head">
              ${grpCbHtml}
              <span class="pt-tree-dot scope-${esc(grp.dot)}"></span>
              <span class="pt-tree-group-title">${esc(grp.label)}</span>
              <span class="pt-tree-group-cnt">${checkable ? `${pickedInGrp}/${items.length}` : items.length}</span>
              ${grpAddHtml}
            </summary>
            <div class="pt-tree-group-items" role="group">
              ${items.map((node, i) => renderPointItem(node, i, items.length)).join("") || `<div class="pt-tree-empty">暂无点位</div>`}
            </div>
          </details>
        `;
      })
      .join("")}</div>`;
  }

  /**
   * 绑定左侧点位树与右侧主工作区的拖拽调宽交互（共用持久化偏好宽度）
   */
  function bindWorkspaceColResizer(wsEl, colResizer, storageKey = "forecast.pointsTree.width.v2") {
    if (!wsEl) return;
    const applyTreeW = (w) => {
      const clamped = Math.max(210, Math.min(400, Math.round(w)));
      wsEl.style.setProperty("--pt-tree-w", `${clamped}px`);
      try { localStorage.setItem(storageKey, String(clamped)); } catch (_) {}
    };
    try {
      const savedW = Number.parseFloat(localStorage.getItem(storageKey));
      if (Number.isFinite(savedW)) applyTreeW(savedW);
    } catch (_) {}
    if (!colResizer) return;
    let sx = null, sw = 264;
    colResizer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      sx = e.clientX;
      sw = wsEl.firstElementChild?.getBoundingClientRect().width || 264;
      colResizer.classList.add("is-dragging");
      document.body.classList.add("layout-resizing");
      colResizer.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    colResizer.addEventListener("pointermove", (e) => {
      if (sx === null) return;
      applyTreeW(sw + (e.clientX - sx));
    });
    const stopCol = () => {
      if (sx === null) return;
      sx = null;
      colResizer.classList.remove("is-dragging");
      document.body.classList.remove("layout-resizing");
    };
    colResizer.addEventListener("pointerup", stopCol);
    colResizer.addEventListener("pointercancel", stopCol);
    colResizer.addEventListener("dblclick", () => applyTreeW(264));
  }

  /**
   * 为任意单选工作台页面（训练 / 预测监视 / 周期统计 / 精度评价）生成左侧分类点位树 HTML 与交互绑定
   */
  function renderSingleSelectTreeShell({ idPrefix, domain, domainMeta, points, selectedId, keyword = "" }) {
    const treeHtml = buildDomainPointTreeHtml({
      domain,
      points,
      selectedId,
      keyword,
      editable: false,
    });
    return `
      <aside class="panel points-tree-panel" aria-label="${esc(domainMeta.shortLabel)}点位分类树">
        <div class="panel-head">
          <h2>${esc(domainMeta.shortLabel)}点位树 (${points.length})</h2>
        </div>
        <div class="pt-tree-toolbar">
          <input id="${esc(idPrefix)}TreeSearch" class="ctrl" type="search" value="${esc(keyword)}" placeholder="搜索点位编号 / 名称 / SAMP">
        </div>
        <div class="pt-tree-scroll" id="${esc(idPrefix)}TreeScroll">
          ${treeHtml}
        </div>
      </aside>
      <button type="button" class="points-col-resizer" id="${esc(idPrefix)}ColResizer" role="separator" aria-orientation="vertical" title="拖动调节左侧点位树宽度 · 双击复位"></button>
    `;
  }

  function bindSingleSelectTreeShell({ idPrefix, domain, points, selectedId, searchStoreKey, state, onSelect }) {
    bindWorkspaceColResizer(
      document.getElementById(`${idPrefix}Workspace`),
      document.getElementById(`${idPrefix}ColResizer`)
    );
    const scrollEl = document.getElementById(`${idPrefix}TreeScroll`);
    const searchEl = document.getElementById(`${idPrefix}TreeSearch`);
    const bindRows = () => {
      if (!scrollEl) return;
      scrollEl.querySelectorAll("[data-tree-pt]").forEach((row) => {
        row.addEventListener("click", () => {
          const pid = row.dataset.treePt;
          if (!pid || pid === state.selectedPoint) return;
          state.selectedPoint = pid;
          state.selectedPointByDomain[domain] = pid;
          scrollEl.querySelectorAll("[data-tree-pt]").forEach((r) => {
            const active = r.dataset.treePt === pid;
            r.classList.toggle("is-selected", active);
            r.closest(".pt-tree-leaf")?.setAttribute("aria-selected", active ? "true" : "false");
          });
          onSelect?.(pid);
        });
      });
    };
    bindRows();
    searchEl?.addEventListener("input", (e) => {
      const kw = e.target.value || "";
      if (!state._treeSearchByKey) state._treeSearchByKey = {};
      state._treeSearchByKey[searchStoreKey] = kw;
      if (scrollEl) {
        scrollEl.innerHTML = buildDomainPointTreeHtml({
          domain,
          points,
          selectedId: state.selectedPoint || selectedId,
          keyword: kw,
          editable: false,
        });
        bindRows();
      }
    });
  }

  window.ForecastPointTree = {
    getScopeGroupDefs,
    buildDomainPointTreeHtml,
    bindWorkspaceColResizer,
    renderSingleSelectTreeShell,
    bindSingleSelectTreeShell,
  };

  /* ==================== 1. 点位定义 (/points) ==================== */
  async function renderDomainPoints(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const domainPoints = state.pointsForDomain(domain);
    const scopeFilter = domain === "weather" ? "all" : (state.pointScopeFilter || "all");
    const visiblePoints = scopeFilter === "all" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === scopeFilter);
    const activePt = visiblePoints.find((p) => p.id === state.selectedPoint) || visiblePoints[0] || null;
    if (activePt) {
      state.selectedPoint = activePt.id;
      state.selectedPointByDomain[domain] = activePt.id;
    }

    const [devCatalog, sampRes, settingsRes] = await Promise.all([
      domain === "weather"
        ? Promise.resolve({ status: "ok", db_path: "", groups: [], devices: [] })
        : api.get(`/api/model-devices?domain=${encodeURIComponent(domain)}`).catch(() => ({ status: "error", db_path: "", groups: [], devices: [] })),
      api.get("/api/samp-points").catch(() => ({ status: "error", db_path: "", points: [] })),
      api.get("/api/settings").catch(() => ({ settings: {} })),
    ]);
    if (ctx.isStale?.()) return;

    const allDevices = devCatalog.devices || [];
    const deviceGroups = devCatalog.groups || [];
    const deviceById = new Map(allDevices.map((d) => [d.device_id, d]));
    const sampList = sampRes.points || state.sampPoints || [];
    const settingsObj = settingsRes.settings || {};
    const pointModelsMap = settingsObj.pointModels || {};
    const weatherPts = state.points.filter((p) => p.domain === "weather");

    const domainDeviceSet = new Set(allDevices.map((d) => d.device_id));
    const countDomainDevices = (pt) => (Array.isArray(pt.device_ids) ? pt.device_ids.filter((id) => domainDeviceSet.has(id)).length : 0);

    const kpis = [
      { label: "库", value: domainMeta.dbName, tone: "accent" },
      { label: `${domainMeta.shortLabel}点位`, value: `${domainPoints.filter((p) => p.enabled).length}/${domainPoints.length}`, tone: "ok" },
    ];
    if (domain === "renewable") {
      const totalPv = domainPoints.reduce((s, p) => s + Number(p.pv || 0), 0);
      const totalWind = domainPoints.reduce((s, p) => s + Number(p.wind || 0), 0);
      kpis.push({ label: "模型设备", value: String(allDevices.length), unit: "台", tone: "accent" });
      kpis.push({ label: "风电装机", value: num(totalWind, 0), unit: "kW", tone: "ok" });
      kpis.push({ label: "光伏装机", value: num(totalPv, 0), unit: "kW" });
    } else if (domain === "load") {
      const totalLoad = domainPoints.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
      kpis.push({ label: "负荷设备", value: String(allDevices.length), unit: "台", tone: "accent" });
      kpis.push({ label: "额定负荷", value: num(totalLoad, 0), unit: "kW", tone: "warn" });
    } else {
      const sampBound = domainPoints.filter((p) => Boolean(p.samp_point_id)).length;
      kpis.push({ label: "SAMP 关联", value: `${sampBound}/${domainPoints.length}`, tone: sampBound === domainPoints.length ? "ok" : "warn" });
    }
    U().renderKpiStrip(kpis);

    const wxCalEnabledOf = (pid) => {
      const globalOff = String(settingsObj.localWeatherCalibration || "enabled") === "disabled";
      const cfg = settingsObj[`microWeatherConfig.${pid}`];
      if (cfg && typeof cfg.enable_local_calibration === "boolean") return cfg.enable_local_calibration && !globalOff;
      return !globalOff;
    };

    const headCols =
      domain === "weather"
        ? `<th>点位编号</th><th>气象站名称</th><th>SAMP 历史点位</th><th class="num">纬度</th><th class="num">经度</th><th>微气象校准</th><th>状态</th><th>操作</th>`
        : domain === "renewable"
        ? `<th>点位编号</th><th>名称</th><th>粒度</th><th>气象输入</th><th>关联设备</th><th>SAMP 历史点位</th><th class="num">风 / 光 (kW)</th><th>状态</th><th>操作</th>`
        : `<th>点位编号</th><th>名称</th><th>粒度</th><th>气象输入</th><th>关联设备</th><th>SAMP 历史点位</th><th class="num">额定负荷 (kW)</th><th>状态</th><th>操作</th>`;

    const buildSelectedRowHtml = (pt) => {
      if (!pt) return `<tr><td colspan="${domain === "weather" ? 8 : 9}" class="empty-cell">请在左侧点位树选择或新增点位</td></tr>`;
      const actions = `
        <button type="button" class="btn-link" data-edit-pt="${esc(pt.id)}">编辑</button>
      `;
      const statusCell = `<span class="pill ${pt.enabled ? "ok" : "danger"}">${pt.enabled ? "启用" : "停用"}</span>`;
      const sampCell = pt.samp_point_id
        ? `<span class="pill mono">${esc(pt.samp_point_id)}</span>`
        : `<span class="pill warn">未绑定</span>`;
      if (domain === "weather") {
        const calOn = wxCalEnabledOf(pt.id);
        return `<tr class="selected">
          <td><b>${esc(pt.id)}</b></td>
          <td>${esc(pt.name)}</td>
          <td>${sampCell}</td>
          <td class="num">${num(pt.lat, 4)}</td>
          <td class="num">${num(pt.lon, 4)}</td>
          <td><button type="button" class="btn-link" data-tog-wxcal="${esc(pt.id)}" data-next-cal="${calOn ? "0" : "1"}"><span class="pill ${calOn ? "ok" : "warn"}">${calOn ? "启用" : "关闭"}</span></button></td>
          <td>${statusCell}</td>
          <td>${actions}</td>
        </tr>`;
      }
      const devCount = countDomainDevices(pt);
      const devBadge = `<span class="pill ${devCount > 0 ? "accent" : "warn"}">${devCount} 台</span>`;
      if (domain === "renewable") {
        return `<tr class="selected">
          <td><b>${esc(pt.id)}</b></td>
          <td>${esc(pt.name)}</td>
          <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
          <td>${pt.weather_point_id ? `<span class="pill">${esc(pt.weather_point_id)}</span>` : "自动"}</td>
          <td>${devBadge}</td>
          <td>${sampCell}</td>
          <td class="num">${num(pt.wind, 0)} / ${num(pt.pv, 0)}</td>
          <td>${statusCell}</td>
          <td>${actions}</td>
        </tr>`;
      }
      return `<tr class="selected">
        <td><b>${esc(pt.id)}</b></td>
        <td>${esc(pt.name)}</td>
        <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
        <td>${pt.weather_point_id ? `<span class="pill">${esc(pt.weather_point_id)}</span>` : "自动"}</td>
        <td>${devBadge}</td>
        <td>${sampCell}</td>
        <td class="num">${num(pt.load_capacity_kw, 0)}</td>
        <td>${statusCell}</td>
        <td>${actions}</td>
      </tr>`;
    };

    // 构建左侧分类点位树：复用公共两级点位树（网 / 群 / 机，名称完整展示，启用增删改）
    const scopeGroupDefs = getScopeGroupDefs(domain);
    const scopeLabelOf = (pt) => {
      if (!pt) return "—";
      if (domain === "weather") return "气象站点";
      const sc = pt.scope_level || "grid";
      return scopeGroupDefs.find((g) => g.id === sc)?.label || t(`scope.${sc}`);
    };

    const buildPointTreeHtml = (pts, selId, kw = "") =>
      buildDomainPointTreeHtml({
        domain,
        points: pts,
        selectedId: selId,
        keyword: kw,
        editable: true,
        metaFormatter: (p) => {
          if (domain === "weather") return `${p.id} · ${Math.abs(Number(p.lat || 0)).toFixed(3)}°S, ${Number(p.lon || 0).toFixed(3)}°E`;
          if (domain === "renewable") return `${p.id} · 风 ${num(p.wind, 0)} / 光 ${num(p.pv, 0)} kW · ${countDomainDevices(p)}台`;
          return `${p.id} · ${num(p.load_capacity_kw, 0)} kW · ${countDomainDevices(p)}台`;
        },
      });

    const distToBase = activePt ? Math.round(geoDistanceMeters(-74.9369, 163.7145, Number(activePt.lat || -74.9369), Number(activePt.lon || 163.7145))) : 0;

    // 右侧下方工作区子标签（局部切换，不重绘左侧点位树与上方单点表）
    const subTabs =
      domain === "weather"
        ? [
            { id: "config", label: "站点地图" },
            { id: "nwp", label: "NWP 预报数据" },
            { id: "history", label: "历史实测 (SAMP)" },
          ]
        : [
            { id: "config", label: domain === "renewable" ? "设备与参数" : "负荷与参数" },
            { id: "history", label: "历史实测 (SAMP)" },
          ];
    const savedSubTab = state.pointsSubTabByDomain?.[domain] || "config";
    let activeSubTab = subTabs.some((tb) => tb.id === savedSubTab) ? savedSubTab : "config";
    if (state.pointsSubTabByDomain) state.pointsSubTabByDomain[domain] = activeSubTab;
    const buildSubTabsHtml = (curTab) =>
      `<div class="seg-group" id="ptSubTabSeg">${subTabs.map((tb) => `<button type="button" class="seg-btn ${curTab === tb.id ? "active" : ""}" data-pt-subtab="${tb.id}">${esc(tb.label)}</button>`).join("")}</div>`;

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="pointsWorkspace">
        <aside class="panel points-tree-panel" aria-label="${esc(domainMeta.shortLabel)}点位分类树">
          <div class="panel-head">
            <h2>${esc(domainMeta.shortLabel)}点位树 (${domainPoints.length})</h2>
            <button type="button" class="btn btn-primary pt-tree-add-root" id="addPointBtn">＋ 新增</button>
          </div>
          <div class="pt-tree-toolbar">
            <input id="ptTreeSearch" class="ctrl" type="search" placeholder="搜索点位编号 / 名称 / SAMP">
          </div>
          <div class="pt-tree-scroll" id="ptTreeScroll">
            ${buildPointTreeHtml(domainPoints, activePt?.id || null, "")}
          </div>
        </aside>

        <button type="button" class="points-col-resizer" id="pointsColResizer" role="separator" aria-orientation="vertical" title="拖动调节左侧点位树宽度 · 双击复位"></button>

        <div class="points-main-col">
          <section class="panel points-selected-panel">
            <div class="table-wrap points-selected-table-wrap">
              <table class="data-table">
                <thead><tr>${headCols}</tr></thead>
                <tbody id="ptSelectedRowBody">${buildSelectedRowHtml(activePt)}</tbody>
              </table>
            </div>
          </section>
          <div class="points-subview-host" id="ptSubViewHost"></div>
        </div>
      </div>
    `;

    // 左右栏宽度拖拽调节（记住偏好并支持双击复位）
    bindWorkspaceColResizer(document.getElementById("pointsWorkspace"), document.getElementById("pointsColResizer"));

    const bindRowActionButtons = (rootEl) => {
      if (!rootEl) return;
      rootEl.querySelectorAll("[data-tog-wxcal]").forEach((btn) => {
        btn.addEventListener("click", async (e) => {
          e.stopPropagation();
          const pid = btn.dataset.togWxcal;
          const nextOn = btn.dataset.nextCal === "1";
          btn.disabled = true;
          try {
            await api.post("/api/micro-weather/config", { point_id: pid, enable_local_calibration: nextOn });
            if (nextOn && String(settingsObj.localWeatherCalibration || "enabled") === "disabled") {
              await api.post("/api/settings", { localWeatherCalibration: "enabled" });
              settingsObj.localWeatherCalibration = "enabled";
            }
            settingsObj[`microWeatherConfig.${pid}`] = { ...(settingsObj[`microWeatherConfig.${pid}`] || {}), enable_local_calibration: nextOn };
            ctx.toast(`${pid} 本地微气象校准已${nextOn ? "启用" : "关闭"}`, "ok");
            syncSelectedSummaryTable(pid);
          } catch (err) {
            ctx.toast(err.message, "error");
            btn.disabled = false;
          }
        });
      });
      rootEl.querySelectorAll("[data-edit-pt]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const pt = state.points.find((x) => x.id === btn.dataset.editPt);
          if (!pt) return;
          ctx.openPointModal(pt, domain, async () => {
            await ctx.reloadMeta();
            renderDomainPoints(ctx);
          });
        });
      });
      rootEl.querySelectorAll("[data-del-pt]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          const id = btn.dataset.delPt;
          ctx.confirmDanger("确认删除预测点", `将永久删除预测点 ${id} 及其历史关联记录，是否继续？`, async () => {
            await api.del(`/api/points/${encodeURIComponent(id)}`);
            ctx.toast(`已删除点位 ${id}`, "ok");
            await ctx.reloadMeta();
            renderDomainPoints(ctx);
          });
        });
      });
      rootEl.querySelectorAll("[data-tree-add-scope]").forEach((btn) => {
        btn.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const scope = btn.dataset.treeAddScope;
          ctx.openPointModal(null, domain, async () => {
            await ctx.reloadMeta();
            renderDomainPoints(ctx);
          }, null, scope);
        });
      });
    };

    const syncSelectedSummaryTable = (pid) => {
      const selPt = domainPoints.find((p) => p.id === pid) || domainPoints[0] || null;
      const headEl = document.getElementById("ptSelectedHeading");
      if (headEl) headEl.textContent = selPt ? `${selPt.id} · ${selPt.name}` : `${domainMeta.label}点位`;
      const sBadge = document.getElementById("ptSelectedScopeBadge");
      if (sBadge) sBadge.textContent = scopeLabelOf(selPt);
      const tbodyEl = document.getElementById("ptSelectedRowBody");
      if (tbodyEl) {
        tbodyEl.innerHTML = buildSelectedRowHtml(selPt);
        bindRowActionButtons(tbodyEl);
      }
      stage.querySelectorAll("[data-tree-pt]").forEach((row) => {
        row.classList.toggle("is-selected", row.dataset.treePt === selPt?.id);
      });
      return selPt;
    };

    let onTreeSelect = (pid) => { syncSelectedSummaryTable(pid); };
    let subViewSeq = 0;

    const bindPointTreeEvents = () => {
      const treeScroll = document.getElementById("ptTreeScroll");
      if (!treeScroll) return;
      bindRowActionButtons(treeScroll);
      treeScroll.querySelectorAll("[data-tree-pt]").forEach((row) => {
        row.addEventListener("click", (e) => {
          if (e.target.closest("button")) return;
          const pid = row.dataset.treePt;
          state.selectedPoint = pid;
          state.selectedPointByDomain[domain] = pid;
          onTreeSelect(pid);
        });
      });
    };

    const collapsedGroups = new Set();
    let searchKw = "";

    const switchSubTab = (nextTab) => {
      if (!nextTab || nextTab === activeSubTab) return;
      activeSubTab = nextTab;
      if (state.pointsSubTabByDomain) state.pointsSubTabByDomain[domain] = nextTab;
      mountActiveSubView(state.selectedPoint || activePt?.id || null);
    };

    async function mountActiveSubView(initialPid) {
      const mySeq = ++subViewSeq;
      const hostEl = document.getElementById("ptSubViewHost");
      if (!hostEl) return;
      const curSubTabsHtml = buildSubTabsHtml(activeSubTab);
      const localCtx = {
        ...ctx,
        isStale: () => Boolean(ctx.isStale?.() || mySeq !== subViewSeq),
      };

      const bindLocalSubTabs = () => {
        hostEl.querySelectorAll("#ptSubTabSeg [data-pt-subtab]").forEach((btn) => {
          btn.addEventListener("click", () => switchSubTab(btn.dataset.ptSubtab));
        });
      };

      /* ---------- A. 单点数据核验模式（NWP 预报 / SAMP 历史实测） ---------- */
      if (activeSubTab !== "config") {
        // 仅首次进入数据模式或宿主结构不同时构建内嵌容器，数据标签间切换不闪白整页
        let embHost = hostEl.querySelector("#ptEmbeddedDataHost");
        if (!embHost) {
          hostEl.innerHTML = `<div class="points-embedded-host" id="ptEmbeddedDataHost"></div>`;
          embHost = hostEl.querySelector("#ptEmbeddedDataHost");
        }
        const mountPointData = async (pid) => {
          const targetPt = syncSelectedSummaryTable(pid);
          await window.ForecastDataSourcesViews?.renderEmbeddedPointDataPanel({
            host: embHost,
            ctx: localCtx,
            point: targetPt,
            mode: activeSubTab,
            subTabsHtml: curSubTabsHtml,
            onSwitchTab: switchSubTab,
          });
        };
        onTreeSelect = (pid) => { mountPointData(pid); };
        await mountPointData(initialPid);
        return;
      }

      /* ---------- B. 气象域配置态：右侧下方极地地图局部挂载 ---------- */
      if (domain === "weather") {
        hostEl.innerHTML = `
          <section class="panel points-map-panel">
            <div class="panel-head">
              <div class="points-head-left">
                ${curSubTabsHtml}
              </div>
              <div class="panel-head-actions">
                <span class="chart-readout" id="ptMapCursorReadout">74.9369°S, 163.7145°E</span>
              </div>
            </div>
            <div class="polar-map-wrap">
              <svg class="chart-svg polar-map-svg" id="ptPolarMapSvg"></svg>
            </div>
          </section>
        `;
        bindLocalSubTabs();
        const renderMap = (selId) => {
          const selPt = syncSelectedSummaryTable(selId);
          const infoEl = document.getElementById("ptMapActiveInfo");
          if (infoEl && selPt) {
            const dM = Math.round(geoDistanceMeters(-74.9369, 163.7145, Number(selPt.lat || -74.9369), Number(selPt.lon || 163.7145)));
            infoEl.textContent = `${selPt.id} · 距主站 ${dM}m (${Math.abs(Number(selPt.lat)).toFixed(4)}°S, ${Number(selPt.lon).toFixed(4)}°E)`;
          }
          renderPolarPointsMap(document.getElementById("ptPolarMapSvg"), visiblePoints, {
            domain,
            selectedId: selPt?.id || null,
            coordReadoutEl: document.getElementById("ptMapCursorReadout"),
            onSelectPoint: (pid) => {
              state.selectedPoint = pid;
              state.selectedPointByDomain[domain] = pid;
              renderMap(pid);
            },
            onPickCoord: (coord) => {
              ctx.openPointModal(null, domain, async () => {
                await ctx.reloadMeta();
                renderDomainPoints(ctx);
              }, coord);
            },
          });
        };
        onTreeSelect = (pid) => { renderMap(pid); };
        renderMap(initialPid);
        return;
      }

      /* ---------- C. 新能源 / 负荷域配置态：设备列表树多选 ↔ 参数配置双栏 ---------- */
      hostEl.innerHTML = `
        <div class="points-config-shell">
          <section class="panel points-work-bar">
            <div class="points-head-left">
              ${curSubTabsHtml}
              <div class="pt-dev-summary-inline" id="ptDevSummaryBar"></div>
            </div>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="ptSyncCapBtn">${domain === "renewable" ? "同步装机" : "同步负荷"}</button>
              <button type="button" class="btn btn-primary" id="ptSaveCfgBtn">保存配置</button>
            </div>
          </section>
          <div class="points-device-split">
            <section class="panel device-tree-panel">
              <div class="device-tree-toolbar">
                <input id="devTreeSearch" class="ctrl" type="search" value="${esc(searchKw)}" placeholder="${domain === "renewable" ? "筛选新能源设备" : "筛选负荷设备"} (${allDevices.length})">
                <span class="pill accent" id="devPickedBadge">已选 0 台</span>
                <button type="button" class="btn-link" id="devSelectAllBtn">全选</button>
                <button type="button" class="btn-link" id="devClearAllBtn">清空</button>
              </div>
              <div class="device-tree-body" id="devTreeBody"></div>
            </section>

            <section class="panel point-config-panel">
              <div class="panel-head">
                <h2 id="ptCfgTitle">参数配置</h2>
              </div>
              <div class="point-config-body" id="ptConfigBody"></div>
            </section>
          </div>
        </div>
      `;
      bindLocalSubTabs();

      let currentPtId = initialPid;
      let selectedDevSet = new Set();
      let syncedCapDraft = null;

      const getCurrentPt = () => visiblePoints.find((p) => p.id === currentPtId) || visiblePoints[0] || null;

      const devSpecText = (d) => {
        if (d.category === "wind") return `切入 ${num(d.specs?.cut_in_mps, 1)} / 额定 ${num(d.specs?.rated_mps, 0)} m/s`;
        if (d.category === "pv") {
          const effRaw = Number(d.specs?.efficiency || 0);
          const effPct = effRaw > 1 ? effRaw : effRaw * 100;
          return `效率 ${num(effPct, effPct % 1 ? 1 : 0)}%`;
        }
        if (d.category === "hydro_load") return `氢流 ${num(d.specs?.flow_set, 2)}`;
        return `节点 ${d.node ?? "—"}`;
      };

      const devCatDotCls = (cat) =>
        cat === "wind" ? "cat-wind" : cat === "pv" ? "cat-pv" : cat === "hydro_load" ? "cat-hydro" : cat === "dc_load" ? "cat-dc" : "cat-ac";

      const summarizePicked = () => {
        const pickedDevs = [...selectedDevSet].map((id) => deviceById.get(id)).filter(Boolean);
        let windCnt = 0, pvCnt = 0, windKw = 0, pvKw = 0, loadKw = 0;
        for (const d of pickedDevs) {
          const kw = Number(d.rated_kw || 0);
          if (d.category === "wind") { windCnt++; windKw += kw; }
          else if (d.category === "pv") { pvCnt++; pvKw += kw; }
          else { loadKw += kw; }
        }
        return { pickedDevs, windCnt, pvCnt, windKw: Math.round(windKw * 10) / 10, pvKw: Math.round(pvKw * 10) / 10, loadKw: Math.round(loadKw * 10) / 10 };
      };

      const renderPickedDeviceListTree = () => {
        const host = document.getElementById("ptDevChips");
        if (!host) return;
        const groupedPicked = deviceGroups
          .map((grp) => {
            const devs = (grp.devices || []).filter((d) => selectedDevSet.has(d.device_id));
            return { grp, devs };
          })
          .filter((x) => x.devs.length > 0);
        if (!groupedPicked.length) {
          host.innerHTML = `<div class="empty-inline" style="padding:8px 10px">请在左侧设备列表树勾选 1 台或多台${domain === "renewable" ? "风电/光伏" : "负荷"}设备</div>`;
          return;
        }
        const kwHead = domain === "renewable" ? "装机 (kW)" : "负荷 (kW)";
        const rowsHtml = groupedPicked
          .map(({ grp, devs }) => {
            const sumKw = devs.reduce((acc, d) => acc + Number(d.rated_kw || 0), 0);
            const catCls = devCatDotCls(devs[0]?.category);
            return `
              <tr class="tl-group-row is-compact-grp">
                <td class="tl-tree-cell">
                  <span class="tl-cat-dot ${catCls}"></span>
                  <span class="tl-grp-name">${esc(grp.label)}</span>
                  <span class="tl-grp-cnt">${devs.length} 台</span>
                </td>
                <td class="num mono tl-kw-cell">${num(sumKw, 1)}</td>
                <td class="tl-act-cell"></td>
              </tr>
              ${devs
                .map((d, idx) => {
                  const isLast = idx === devs.length - 1;
                  return `<tr class="tl-leaf-row ${isLast ? "is-last" : ""}" title="${esc(d.device_id)} · ${esc(devSpecText(d))}">
                    <td class="tl-tree-cell tl-leaf-indent">
                      <span class="tl-branch ${isLast ? "is-last" : ""}" aria-hidden="true"></span>
                      <span class="tl-dev-name">${esc(d.name)}</span>
                    </td>
                    <td class="num mono tl-kw-cell">${num(d.rated_kw, 1)}</td>
                    <td class="tl-act-cell"><button type="button" class="pt-tree-op danger" data-unpick-dev="${esc(d.device_id)}" title="取消关联 ${esc(d.name)}">×</button></td>
                  </tr>`;
                })
                .join("")}
            `;
          })
          .join("");
        host.innerHTML = `
          <div class="tree-list-wrap is-compact">
            <table class="data-table tree-list-table is-compact">
              <colgroup>
                <col>
                <col style="width:86px">
                <col style="width:28px">
              </colgroup>
              <thead><tr><th>已选设备</th><th class="num">${kwHead}</th><th></th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
        `;
        host.querySelectorAll("[data-unpick-dev]").forEach((btn) => {
          btn.addEventListener("click", () => {
            selectedDevSet.delete(btn.dataset.unpickDev);
            renderDeviceTree();
          });
        });
      };

      const refreshPickedSummaryUI = () => {
        const s = summarizePicked();
        const badge = document.getElementById("devPickedBadge");
        if (badge) badge.textContent = `已选 ${s.pickedDevs.length} 台`;

        const summaryEl = document.getElementById("ptDevSummaryBar");
        if (summaryEl) {
          summaryEl.innerHTML =
            domain === "renewable"
              ? `<span class="pill ok">风 ${s.windCnt}台 · ${num(s.windKw, 0)}kW</span>
                 <span class="pill accent">光 ${s.pvCnt}台 · ${num(s.pvKw, 0)}kW</span>`
              : `<span class="pill warn">负荷 ${s.pickedDevs.length}台 · ${num(s.loadKw, 1)}kW</span>`;
        }

        renderPickedDeviceListTree();

        deviceGroups.forEach((grp) => {
          const gIds = (grp.devices || []).map((d) => d.device_id);
          const pickedInGrp = gIds.filter((id) => selectedDevSet.has(id)).length;
          const gCb = document.querySelector(`[data-grp-cb="${CSS.escape(grp.group_id)}"]`);
          if (gCb) {
            gCb.checked = gIds.length > 0 && pickedInGrp === gIds.length;
            gCb.indeterminate = pickedInGrp > 0 && pickedInGrp < gIds.length;
          }
          const gCnt = document.querySelector(`[data-grp-cnt="${CSS.escape(grp.group_id)}"]`);
          if (gCnt) gCnt.textContent = `${pickedInGrp}/${gIds.length}`;
        });
      };

      const renderDeviceTree = () => {
        const host = document.getElementById("devTreeBody");
        if (!host) return;
        const kw = searchKw.trim().toLowerCase();
        if (!deviceGroups.length) {
          host.innerHTML = `<div class="empty-cell">未从 devices.db 检测到${domain === "renewable" ? "新能源" : "负荷"}设备</div>`;
          refreshPickedSummaryUI();
          return;
        }
        const kwHeader = domain === "renewable" ? "容量 (kW)" : "负荷 (kW)";
        const bodyRows = deviceGroups
          .map((grp) => {
            const devs = (grp.devices || []).filter((d) => {
              if (!kw) return true;
              return (
                String(d.name || "").toLowerCase().includes(kw) ||
                String(d.device_id || "").toLowerCase().includes(kw) ||
                String(d.node ?? "").toLowerCase().includes(kw)
              );
            });
            if (kw && !devs.length) return "";
            const isOpen = kw ? true : !collapsedGroups.has(grp.group_id);
            const gTotalKw = (grp.devices || []).reduce((acc, d) => acc + Number(d.rated_kw || 0), 0);
            const pickedInGrp = (grp.devices || []).filter((d) => selectedDevSet.has(d.device_id)).length;
            const catCls = devCatDotCls(grp.devices?.[0]?.category);
            const groupRow = `
              <tr class="tl-group-row ${isOpen ? "is-open" : ""}" data-grp-toggle="${esc(grp.group_id)}">
                <td class="tl-tree-cell">
                  <button type="button" class="tl-toggle" data-grp-toggle-btn="${esc(grp.group_id)}" aria-expanded="${isOpen ? "true" : "false"}" title="${isOpen ? "折叠" : "展开"}">${isOpen ? "▾" : "▸"}</button>
                  <input type="checkbox" class="dev-cb" data-grp-cb="${esc(grp.group_id)}" ${grp.devices.length && pickedInGrp === grp.devices.length ? "checked" : ""}>
                  <span class="tl-cat-dot ${catCls}"></span>
                  <span class="tl-grp-name">${esc(grp.label)}</span>
                  <span class="tl-grp-cnt" data-grp-cnt="${esc(grp.group_id)}">${pickedInGrp}/${grp.devices.length}</span>
                </td>
                <td class="num mono tl-kw-cell">${num(gTotalKw, 1)}</td>
              </tr>
            `;
            if (!isOpen) return groupRow;
            const leafRows = devs.length
              ? devs
                  .map((d, idx) => {
                    const checked = selectedDevSet.has(d.device_id);
                    const isLast = idx === devs.length - 1;
                    const specTxt = devSpecText(d);
                    return `
                      <tr class="tl-leaf-row ${checked ? "is-checked" : ""} ${isLast ? "is-last" : ""}" data-dev-row="${esc(d.device_id)}" title="${esc(d.device_id)} · ${esc(specTxt)}">
                        <td class="tl-tree-cell tl-leaf-indent">
                          <span class="tl-branch ${isLast ? "is-last" : ""}" aria-hidden="true"></span>
                          <input type="checkbox" class="dev-cb" data-dev-cb="${esc(d.device_id)}" ${checked ? "checked" : ""}>
                          <span class="tl-dev-name">${esc(d.name)}</span>
                        </td>
                        <td class="num mono tl-kw-cell">${num(d.rated_kw, 1)}</td>
                      </tr>
                    `;
                  })
                  .join("")
              : `<tr class="tl-empty-row"><td colspan="2" class="empty-cell">无匹配设备</td></tr>`;
            return groupRow + leafRows;
          })
          .join("");

        host.innerHTML = `
          <div class="tree-list-wrap">
            <table class="data-table tree-list-table">
              <colgroup>
                <col>
                <col style="width:92px">
              </colgroup>
              <thead>
                <tr>
                  <th>设备列表树</th>
                  <th class="num">${kwHeader}</th>
                </tr>
              </thead>
              <tbody>${bodyRows || `<tr><td colspan="2" class="empty-cell">无匹配设备</td></tr>`}</tbody>
            </table>
          </div>
        `;

        host.querySelectorAll("[data-grp-toggle]").forEach((row) => {
          row.addEventListener("click", (e) => {
            if (e.target.closest("input[type='checkbox']")) return;
            const gid = row.dataset.grpToggle;
            if (collapsedGroups.has(gid)) collapsedGroups.delete(gid);
            else collapsedGroups.add(gid);
            renderDeviceTree();
          });
        });

        host.querySelectorAll("[data-grp-cb]").forEach((cb) => {
          cb.addEventListener("click", (e) => e.stopPropagation());
          cb.addEventListener("change", () => {
            const grp = deviceGroups.find((g) => g.group_id === cb.dataset.grpCb);
            if (!grp) return;
            (grp.devices || []).forEach((d) => {
              if (cb.checked) selectedDevSet.add(d.device_id);
              else selectedDevSet.delete(d.device_id);
            });
            renderDeviceTree();
          });
        });

        host.querySelectorAll("[data-dev-row]").forEach((row) => {
          row.addEventListener("click", (e) => {
            if (e.target.closest("input[type='checkbox']")) return;
            const cb = row.querySelector("[data-dev-cb]");
            if (!cb) return;
            cb.checked = !cb.checked;
            cb.dispatchEvent(new Event("change", { bubbles: true }));
          });
        });

        host.querySelectorAll("[data-dev-cb]").forEach((cb) => {
          cb.addEventListener("click", (e) => e.stopPropagation());
          cb.addEventListener("change", () => {
            const did = cb.dataset.devCb;
            if (cb.checked) selectedDevSet.add(did);
            else selectedDevSet.delete(did);
            cb.closest(".tl-leaf-row")?.classList.toggle("is-checked", cb.checked);
            refreshPickedSummaryUI();
          });
        });

        refreshPickedSummaryUI();
      };

      const renderConfigForm = () => {
        const pt = getCurrentPt();
        const titleEl = document.getElementById("ptCfgTitle");
        const bodyEl = document.getElementById("ptConfigBody");
        if (!bodyEl) return;
        if (!pt) {
          if (titleEl) titleEl.textContent = "默认模型与已关联设备";
          bodyEl.innerHTML = `<div class="empty-cell">请先新增或选择一个预测点</div>`;
          return;
        }
        if (titleEl) titleEl.textContent = `${pt.id} · 默认模型与已关联设备`;

        const pm = pointModelsMap[pt.id] || {};
        const wkModel = pm.week_ahead || "weighted_ensemble";
        const daModel = pm.day_ahead || "weighted_ensemble";
        const usModel = pm.ultrashort || "hybrid_ridge";
        const stratOpts = (val) => STRATEGIES.map((s) => `<option value="${esc(s.id)}" ${val === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("");

        bodyEl.innerHTML = `
          <div class="pt-cfg-grid pt-cfg-grid-3">
            <label class="field"><span>周前 7d 默认模型</span><select id="cfgModWk" class="ctrl">${stratOpts(wkModel)}</select></label>
            <label class="field"><span>日前 24h 默认模型</span><select id="cfgModDa" class="ctrl">${stratOpts(daModel)}</select></label>
            <label class="field"><span>日内 4h 默认模型</span><select id="cfgModUs" class="ctrl">${stratOpts(usModel)}</select></label>
          </div>
          <div class="pt-dev-chips-wrap">
            <div class="pt-chips-label">已关联模型设备</div>
            <div class="pt-dev-chips" id="ptDevChips"></div>
          </div>
        `;
        refreshPickedSummaryUI();
      };

      const selectPoint = (pid) => {
        currentPtId = pid;
        syncedCapDraft = null;
        state.selectedPoint = pid;
        state.selectedPointByDomain[domain] = pid;
        const pt = syncSelectedSummaryTable(pid);
        const rawIds = Array.isArray(pt?.device_ids) ? pt.device_ids : [];
        selectedDevSet = new Set(rawIds.filter((id) => domainDeviceSet.has(id)));
        renderConfigForm();
        renderDeviceTree();
      };

      onTreeSelect = (pid) => { selectPoint(pid); };
      selectPoint(initialPid);

      document.getElementById("devTreeSearch")?.addEventListener("input", (e) => {
        searchKw = e.target.value || "";
        renderDeviceTree();
      });
      document.getElementById("devSelectAllBtn")?.addEventListener("click", () => {
        allDevices.forEach((d) => selectedDevSet.add(d.device_id));
        renderDeviceTree();
      });
      document.getElementById("devClearAllBtn")?.addEventListener("click", () => {
        selectedDevSet.clear();
        renderDeviceTree();
      });
      document.getElementById("ptSyncCapBtn")?.addEventListener("click", () => {
        const pt = getCurrentPt();
        const s = summarizePicked();
        if (!pt || !s.pickedDevs.length) { ctx.toast("请先在左侧勾选至少 1 台设备", "warn"); return; }
        if (domain === "renewable") {
          syncedCapDraft = { wind: s.windKw, pv: s.pvKw };
          const previewPt = { ...pt, wind: s.windKw, pv: s.pvKw, device_ids: [...selectedDevSet] };
          const tbodyEl = document.getElementById("ptSelectedRowBody");
          if (tbodyEl) { tbodyEl.innerHTML = buildSelectedRowHtml(previewPt); bindRowActionButtons(tbodyEl); }
          ctx.toast(`已同步装机：风电 ${s.windKw} kW / 光伏 ${s.pvKw} kW（点击“保存配置”落库）`, "ok");
        } else {
          syncedCapDraft = { load_capacity_kw: s.loadKw };
          const previewPt = { ...pt, load_capacity_kw: s.loadKw, device_ids: [...selectedDevSet] };
          const tbodyEl = document.getElementById("ptSelectedRowBody");
          if (tbodyEl) { tbodyEl.innerHTML = buildSelectedRowHtml(previewPt); bindRowActionButtons(tbodyEl); }
          ctx.toast(`已同步额定负荷：${s.loadKw} kW（点击“保存配置”落库）`, "ok");
        }
      });

      document.getElementById("ptSaveCfgBtn")?.addEventListener("click", async (e) => {
        const pt = getCurrentPt();
        if (!pt) return;
        const sampPrefix = domain === "load" ? "load" : "renewgen";
        const sampPointId = String(pt.samp_point_id || `samp_${sampPrefix}_${pt.id.toLowerCase()}`).trim();
        if (!selectedDevSet.size) { ctx.toast(`请至少在左侧关联 1 台${domain === "renewable" ? "风电或光伏" : "负荷"}设备`, "warn"); return; }

        const otherDomainIds = (Array.isArray(pt.device_ids) ? pt.device_ids : []).filter((id) => !domainDeviceSet.has(id));
        const mergedDeviceIds = [...otherDomainIds, ...selectedDevSet];
        const weatherPt = pt.weather_point_id || null;
        const nextWind = domain === "renewable" ? Number(syncedCapDraft?.wind ?? pt.wind ?? 0) : Number(pt.wind ?? 0);
        const nextPv = domain === "renewable" ? Number(syncedCapDraft?.pv ?? pt.pv ?? 0) : Number(pt.pv ?? 0);
        const nextLoad = domain === "load" ? Number(syncedCapDraft?.load_capacity_kw ?? pt.load_capacity_kw ?? 0) : Number(pt.load_capacity_kw ?? 0);
        const btn = e.currentTarget;
        if (btn) btn.disabled = true;
        try {
          await api.post("/api/points", {
            id: pt.id,
            name: pt.name,
            type: pt.type || `${domainMeta.label}点位`,
            domain: pt.domain || domain,
            scope_level: pt.scope_level || "grid",
            weather_point_id: weatherPt,
            parent_point_id: pt.parent_point_id || null,
            samp_point_id: sampPointId,
            device_ids: mergedDeviceIds,
            lat: Number(pt.lat ?? -74.9369),
            lon: Number(pt.lon ?? 163.7145),
            update_only: true,
            pv: nextPv,
            wind: nextWind,
            load_capacity_kw: nextLoad,
            enabled: pt.enabled !== false,
            model: pt.model || "多模型加权平均集成",
            source: `气象预测输入 (${weatherPt || "自动"})`,
          });

          const nextPointModels = {
            ...pointModelsMap,
            [pt.id]: {
              week_ahead: document.getElementById("cfgModWk")?.value || "weighted_ensemble",
              day_ahead: document.getElementById("cfgModDa")?.value || "weighted_ensemble",
              ultrashort: document.getElementById("cfgModUs")?.value || "hybrid_ridge",
            },
          };
          await api.post("/api/settings", { ...settingsObj, pointModels: nextPointModels });
          pointModelsMap[pt.id] = nextPointModels[pt.id];
          pt.device_ids = mergedDeviceIds;
          pt.wind = nextWind;
          pt.pv = nextPv;
          pt.load_capacity_kw = nextLoad;
          syncedCapDraft = null;
          syncSelectedSummaryTable(pt.id);
          await ctx.reloadMeta();
          ctx.toast(`已保存 ${pt.id} 关联设备（${selectedDevSet.size} 台）与默认模型`, "ok");
        } catch (err) {
          ctx.toast(err.message, "error");
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    await mountActiveSubView(activePt?.id || null);

    bindPointTreeEvents();
    document.getElementById("ptTreeSearch")?.addEventListener("input", (e) => {
      const scroll = document.getElementById("ptTreeScroll");
      if (!scroll) return;
      scroll.innerHTML = buildPointTreeHtml(domainPoints, state.selectedPoint, e.target.value || "");
      bindPointTreeEvents();
    });
    document.getElementById("addPointBtn")?.addEventListener("click", () => {
      ctx.openPointModal(null, domain, async () => {
        await ctx.reloadMeta();
        renderDomainPoints(ctx);
      });
    });
  }

  /* ==================== 2. 模型训练 (/training) ==================== */
  async function renderDomainTraining(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const backendKind = domain === "weather" ? "weather" : "energy";
    const domainPoints = state.pointsForDomain(domain);
    const activePt0 = domainPoints.find((p) => p.id === state.selectedPoint) || domainPoints[0] || null;
    if (activePt0) {
      state.selectedPoint = activePt0.id;
      state.selectedPointByDomain[domain] = activePt0.id;
    }
    const trainableStrategies = STRATEGIES.filter((s) => s.id !== "weighted_ensemble");
    const stratLabel = (sid) => STRATEGIES.find((s) => s.id === sid)?.name || sid || "—";
    const primaryMae = (m) => {
      const met = m.metrics || {};
      const keys = domain === "weather" ? ["wind_speed_mps", "temperature_c"] : domain === "load" ? ["load_kw"] : ["wind_power_kw", "pv_power_kw"];
      for (const k of keys) {
        if (met[k] && Number.isFinite(Number(met[k].mae))) return num(met[k].mae, 2);
      }
      return "—";
    };
    const primaryPicp = (m) => {
      const met = m.metrics || {};
      const keys = domain === "weather" ? ["wind_speed_mps", "temperature_c"] : domain === "load" ? ["load_kw"] : ["wind_power_kw", "pv_power_kw"];
      for (const k of keys) {
        if (met[k] && met[k].picp_80 != null && Number.isFinite(Number(met[k].picp_80))) return `${num(met[k].picp_80, 1)}%`;
      }
      return "—";
    };
    const shortMid = (mid) => {
      const s = String(mid || "");
      return s.includes("-") ? s.split("-").pop() : s.slice(-6);
    };

    const prevKw = state._trainingTreeSearch || "";
    const buildTrainTree = (kw = "") =>
      buildDomainPointTreeHtml({
        domain,
        points: domainPoints,
        selectedId: state.selectedPoint || activePt0?.id || null,
        keyword: kw,
        editable: false,
      });

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="trainingWorkspace">
        <aside class="panel points-tree-panel" aria-label="${esc(domainMeta.shortLabel)}训练点位分类树">
          <div class="panel-head">
            <h2>${esc(domainMeta.shortLabel)}点位树 (${domainPoints.length})</h2>
          </div>
          <div class="pt-tree-toolbar">
            <input id="trPtTreeSearch" class="ctrl" type="search" value="${esc(prevKw)}" placeholder="搜索点位编号 / 名称 / SAMP">
          </div>
          <div class="pt-tree-scroll" id="trPtTreeScroll">
            ${buildTrainTree(prevKw)}
          </div>
        </aside>

        <button type="button" class="points-col-resizer" id="trainingColResizer" role="separator" aria-orientation="vertical" title="拖动调节左侧点位树宽度 · 双击复位"></button>

        <div class="points-main-col">
          <section class="panel compact-form-panel">
            <div class="panel-head" style="margin:0">
              <h2 id="trActivePtTitle">${activePt0 ? `${esc(activePt0.id)} · ${esc(activePt0.name)}` : esc(domainMeta.label)}</h2>
              <div class="panel-head-actions">
                <select id="trStrategySel" class="ctrl" style="width:168px">
                  ${trainableStrategies.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}
                </select>
                <select id="trWinSel" class="ctrl" style="width:120px">
                  <option value="14">训练窗 14 天</option>
                  <option value="30" selected>训练窗 30 天</option>
                  <option value="90">训练窗 90 天</option>
                </select>
                ${domain === "weather" ? `<select id="trLocalCalSel" class="ctrl" style="width:136px" aria-label="本地微气象校准">
                  <option value="auto">微气象校准: 默认</option>
                  <option value="1">微气象校准: 启用</option>
                  <option value="0">微气象校准: 关闭</option>
                </select>` : ""}
                <button type="button" class="btn" id="trAutoRollBtn" ${activePt0 ? "" : "disabled"} title="按自动滚动窗口与防退化守卫执行跨季滚动重训">${esc(t("rolling.runOne"))}</button>
                <button type="button" class="btn btn-primary" id="trRunBtn" ${activePt0 ? "" : "disabled"}>▶ 训练并落盘</button>
              </div>
            </div>
          </section>

          <div class="split-2">
            <section class="panel">
              <div class="panel-head">
                <h2 id="trModelsTitle">模型版本台账 (0)</h2>
                <div class="panel-head-actions">
                  <button type="button" class="btn-link" id="trGoSettingsBtn">${esc(t("rolling.policy"))}</button>
                  <button type="button" class="btn-link" id="trGoRollLogsBtn">${esc(t("rolling.audit"))}</button>
                </div>
              </div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>模型 ID</th><th>算法策略</th><th>周期</th><th>特性</th><th class="num">MAE</th><th class="num">80%覆盖</th><th>状态</th><th>操作</th></tr></thead>
                  <tbody id="trModelsTbody"></tbody>
                </table>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head"><h2 id="trRunsTitle">训练执行记录 (0)</h2></div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>训练任务</th><th>域</th><th>产出模型</th><th>周期</th><th>状态</th><th class="num">样本</th><th>完成时间</th></tr></thead>
                  <tbody id="trRunsTbody"></tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    bindWorkspaceColResizer(document.getElementById("trainingWorkspace"), document.getElementById("trainingColResizer"));

    let trSeq = 0;
    async function refreshTrainingData() {
      const mySeq = ++trSeq;
      const activePt = domainPoints.find((p) => p.id === state.selectedPoint) || domainPoints[0] || null;
      const pointId = activePt?.id || state.selectedPoint;
      const horizon = state.activeHorizon || "day_ahead";
      const titleEl = document.getElementById("trActivePtTitle");
      if (titleEl) titleEl.textContent = activePt ? `${activePt.id} · ${activePt.name}` : domainMeta.label;
      const runBtn = document.getElementById("trRunBtn");
      if (runBtn) runBtn.disabled = !activePt;
      const rollBtn = document.getElementById("trAutoRollBtn");
      if (rollBtn) rollBtn.disabled = !activePt;

      const [modelsRes, trRes, rollStRes] = await Promise.all([
        api.get(`/api/models?point_id=${encodeURIComponent(pointId)}&domain=${encodeURIComponent(domain)}&limit=40`),
        api.get(`/api/training-runs?point_id=${encodeURIComponent(pointId)}&limit=30`),
        api.get("/api/rolling-update/status").catch(() => ({ config: {} })),
      ]);
      if (ctx.isStale?.() || mySeq !== trSeq) return;

      const models = (modelsRes.models || []).filter(
        (m) => (!m.target_kind || m.target_kind === backendKind || m.target_kind === "combined") && (!m.domain || m.domain === domain)
      );
      const runs = (trRes.training_runs || []).filter(
        (r) =>
          (!r.point_id || r.point_id === pointId) &&
          (!r.target_kind || r.target_kind === backendKind || r.target_kind === "combined") &&
          (!r.domain || r.domain === domain)
      );
      const activeModel = models.find((m) => (m.is_active || m.status === "active") && m.horizon === horizon) || models.find((m) => m.is_active || m.status === "active");
      const rCfg = rollStRes?.config || {};
      const rollLabel = rCfg.enabled
        ? `每 ${rCfg.interval_hours || 24}h · ${rCfg.guard_mode === "always_activate" ? "直接切版" : "防退化"}`
        : "已关闭";

      U().renderKpiStrip([
        { label: "库", value: domainMeta.dbName, tone: "accent" },
        { label: "已存模型", value: String(models.length), tone: "ok" },
        { label: "生效模型", value: activeModel ? shortMid(activeModel.model_id) : "未训练", tone: activeModel ? "ok" : "warn" },
        { label: "自动滚动", value: rollLabel, tone: rCfg.enabled ? "ok" : "warn" },
      ]);

      const mTitle = document.getElementById("trModelsTitle");
      if (mTitle) mTitle.textContent = `模型版本台账 (${models.length})`;
      const rTitle = document.getElementById("trRunsTitle");
      if (rTitle) rTitle.textContent = `训练执行记录 (${runs.length})`;

      const domainBadge = (domVal, tk) => {
        const d = domVal || (tk === "weather" ? "weather" : "");
        if (d === "weather") return `<span class="pill accent">气象</span>`;
        if (d === "renewable") return `<span class="pill ok">新能源</span>`;
        if (d === "load") return `<span class="pill warn">负荷</span>`;
        return `<span class="pill">通用</span>`;
      };
      const seasonBadgeOf = (phase) => {
        if (phase === "polar_day") return ` <span class="pill warn" title="南极极昼高辐照季相样本">极昼</span>`;
        if (phase === "polar_night") return ` <span class="pill accent" title="南极极夜低辐照季相样本">极夜</span>`;
        if (phase === "transition") return ` <span class="pill" title="昼夜交替过渡季样本">过渡季</span>`;
        return "";
      };
      const featureBadgeOf = (m) => {
        const dq = m.metrics?.data_quality || m.hyperparams?.data_quality || {};
        const phase = m.hyperparams?.polar_season_phase || dq.polar_season_phase || "";
        const eng = m.hyperparams?.engine || "";
        const engTip = eng === "lightgbm" ? "LightGBM 原生引擎" : eng === "numpy_gbdt" ? "纯 NumPy 零依赖 GBDT 引擎" : "GBDT 梯度提升树";
        const gbdtTag = (m.strategy || m.model_type) === "gbdt_tree" ? ` <span class="pill accent" title="${esc(engTip)}">GBDT</span>` : "";
        if (domain === "weather") {
          const calUsed = dq.local_weather_calibration_used;
          const calTag = calUsed === false ? `<span class="pill warn">纯 NWP</span>` : calUsed === true ? `<span class="pill ok">微气象校准</span>` : `<span class="pill">默认校准</span>`;
          return `${calTag}${gbdtTag}${seasonBadgeOf(phase)}`;
        }
        const domHtml = domainBadge(m.domain, m.target_kind);
        const coldTag = dq.fallback_demo_scaled ? ` <span class="pill warn" title="点位尚无本地历史实测，按装机比例缩放冷启动">冷启动</span>` : "";
        return `${domHtml}${gbdtTag}${seasonBadgeOf(phase)}${coldTag}`;
      };
      const metricsTooltipOf = (m) => {
        const met = m.metrics || {};
        const parts = [];
        for (const [k, v] of Object.entries(met)) {
          if (k === "data_quality" || !v || typeof v !== "object") continue;
          if (v.mae != null) {
            const covTxt = v.picp_80 != null ? ` / 覆盖 ${num(v.picp_80, 1)}%` : "";
            parts.push(`${k}: MAE ${num(v.mae, 3)} / R² ${num(v.r2, 3)}${covTxt}`);
          }
        }
        const lim = m.hyperparams?.capacity_limits;
        if (lim && Object.keys(lim).length) {
          parts.push(`上限 ${Object.entries(lim).map(([k, v]) => `${k}=${num(v, 0)}`).join(", ")}`);
        }
        return parts.join(" · ") || String(m.artifact_path || "");
      };

      const mTbody = document.getElementById("trModelsTbody");
      if (mTbody) {
        mTbody.innerHTML =
          models
            .map((m) => {
              const isActive = Boolean(m.is_active || m.status === "active");
              const fileOk = m.artifact_exists !== false && Boolean(m.artifact_file || m.artifact_path);
              const tip = metricsTooltipOf(m);
              return `<tr class="${isActive ? "selected" : ""}" title="${esc(tip)}">
                <td title="${esc(m.model_id || "")} · ${esc(m.artifact_path || "")}"><b>${esc((m.model_id || "").slice(-10))}</b>${fileOk ? "" : ` <span class="pill danger">缺文件</span>`}</td>
                <td>${esc(stratLabel(m.strategy || m.model_type))}</td>
                <td>${esc(t(`horizon.${m.horizon || horizon}`))}</td>
                <td>${featureBadgeOf(m)}</td>
                <td class="num">${primaryMae(m)}</td>
                <td class="num">${primaryPicp(m)}</td>
                <td><span class="pill ${isActive ? "ok" : ""}">${isActive ? "生效" : "归档"}</span></td>
                <td>
                  ${isActive ? "" : `<button type="button" class="btn-link" data-act-model="${esc(m.model_id)}">设为生效</button>`}
                  <button type="button" class="btn-link" data-upd-model="${esc(m.model_id)}" data-upd-strat="${esc(m.strategy || m.model_type || "hybrid_ridge")}" data-upd-hor="${esc(m.horizon || horizon)}">滚动更新</button>
                  <button type="button" class="btn-link danger" data-del-model="${esc(m.model_id)}">删除</button>
                </td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="8" class="empty-cell">暂无已训练模型</td></tr>`;

        mTbody.querySelectorAll("[data-act-model]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              await api.post("/api/models/activate", { model_id: btn.dataset.actModel });
              ctx.toast(`已切换生效模型：${btn.dataset.actModel.slice(-10)}`, "ok");
              refreshTrainingData();
            } catch (err) {
              ctx.toast(err.message, "error");
              btn.disabled = false;
            }
          });
        });
        mTbody.querySelectorAll("[data-upd-model]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              const updRes = await api.post("/api/model-update", {
                point_id: state.selectedPoint,
                target_kind: backendKind,
                domain,
                horizon: btn.dataset.updHor || state.activeHorizon || "day_ahead",
                window_size: 672,
                strategy: btn.dataset.updStrat || document.getElementById("trStrategySel")?.value || "hybrid_ridge",
              });
              const guardAct = updRes?.guard?.guard_action;
              if (guardAct === "kept_previous") {
                ctx.toast(`防退化守卫拦截：${updRes?.guard?.reason || "保留原生效模型"}`, "warn");
              } else {
                ctx.toast("模型已滚动更新并切换生效", "ok");
              }
              refreshTrainingData();
            } catch (err) {
              ctx.toast(err.message, "error");
            } finally {
              btn.disabled = false;
            }
          });
        });
        mTbody.querySelectorAll("[data-del-model]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const mid = btn.dataset.delModel;
            ctx.confirmDanger("确认删除模型文件", `将永久删除模型 ${mid} 的注册记录及磁盘权重文件，是否继续？`, async () => {
              await api.del(`/api/models/${encodeURIComponent(mid)}`);
              ctx.toast(`已删除模型 ${mid.slice(-10)}`, "ok");
              refreshTrainingData();
            });
          });
        });
      }

      const rTbody = document.getElementById("trRunsTbody");
      if (rTbody) {
        rTbody.innerHTML =
          runs
            .map((r) => `<tr>
              <td><b>${esc((r.training_id || "").slice(-10))}</b></td>
              <td>${domainBadge(r.domain, r.target_kind)}</td>
              <td class="mono">${r.model_id ? esc(String(r.model_id).slice(-10)) : "—"}</td>
              <td>${esc(t(`horizon.${r.horizon || horizon}`))}</td>
              <td>${U().statusPill(r.status || "success")}</td>
              <td class="num">${r.sample_count ?? "—"}</td>
              <td class="num">${U().fmtTs(r.finished_at || r.started_at)}</td>
            </tr>`)
            .join("") || `<tr><td colspan="7" class="empty-cell">暂无训练记录</td></tr>`;
      }
    }

    const bindTrainTreeEvents = () => {
      const scroll = document.getElementById("trPtTreeScroll");
      if (!scroll) return;
      scroll.querySelectorAll("[data-tree-pt]").forEach((row) => {
        row.addEventListener("click", () => {
          const pid = row.dataset.treePt;
          if (!pid || pid === state.selectedPoint) return;
          state.selectedPoint = pid;
          state.selectedPointByDomain[domain] = pid;
          scroll.querySelectorAll("[data-tree-pt]").forEach((r) => {
            const active = r.dataset.treePt === pid;
            r.classList.toggle("is-selected", active);
            r.closest(".pt-tree-leaf")?.setAttribute("aria-selected", active ? "true" : "false");
          });
          refreshTrainingData();
        });
      });
    };
    bindTrainTreeEvents();

    document.getElementById("trPtTreeSearch")?.addEventListener("input", (e) => {
      state._trainingTreeSearch = e.target.value || "";
      const scroll = document.getElementById("trPtTreeScroll");
      if (!scroll) return;
      scroll.innerHTML = buildTrainTree(state._trainingTreeSearch);
      bindTrainTreeEvents();
    });

    document.getElementById("trGoSettingsBtn")?.addEventListener("click", () => ctx.navigate?.("/settings"));
    document.getElementById("trGoRollLogsBtn")?.addEventListener("click", () => {
      state._pendingLogTab = "updates";
      ctx.navigate?.("/logs");
    });

    document.getElementById("trAutoRollBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        try {
          const curPid = state.selectedPoint || activePt0?.id;
          const res = await api.post("/api/rolling-update/run", {
            point_id: curPid,
            domain,
            force: true,
          });
          if (res?.status === "busy") {
            ctx.toast(res.message || "自动滚动更新正在执行中，请稍候", "warn");
            return;
          }
          const act = res?.activated ?? 0;
          const kept = res?.kept_previous ?? 0;
          const failed = res?.failed ?? 0;
          const msg = `滚动更新完成：切新版 ${act} / 防退化保旧 ${kept}${failed ? ` / 失败 ${failed}` : ""}`;
          ctx.toast(msg, failed ? "warn" : "ok");
          refreshTrainingData();
        } catch (err) {
          ctx.toast(err.message, "error");
        }
      };
      if (ctx.withLoading) ctx.withLoading(btn, run);
      else run();
    });

    document.getElementById("trRunBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const run = async () => {
        try {
          const days = Number(document.getElementById("trWinSel").value || 30);
          const curPid = state.selectedPoint || activePt0?.id;
          const calVal = document.getElementById("trLocalCalSel")?.value;
          const calParam = calVal === "1" ? { use_local_weather: true } : calVal === "0" ? { use_local_weather: false } : {};
          const res = await api.post("/api/train", {
            point_id: curPid,
            horizon: state.activeHorizon || "day_ahead",
            target_kind: backendKind,
            domain,
            strategy: document.getElementById("trStrategySel").value,
            // 15 分钟分辨率下每天 96 步（14天=1344、30天=2880、90天=8640）
            window_size: Math.min(8640, Math.max(96, days * 96)),
            ...calParam,
          });
          const mid = res?.results?.[0]?.model_id || "";
          ctx.toast(`训练完成并已落盘生效：${mid ? shortMid(mid) : curPid}`, "ok");
          refreshTrainingData();
        } catch (err) {
          ctx.toast(err.message, "error");
        }
      };
      if (ctx.withLoading) ctx.withLoading(btn, run); else run();
    });

    ctx.setContextChangeHandler?.(refreshTrainingData);
    await refreshTrainingData();
  }

  /* ==================== 3. 算法启动 (/launch) ==================== */
  async function renderDomainLaunch(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const backendKind = domain === "weather" ? "weather" : "energy";
    const domainPoints = state.pointsForDomain(domain);
    const enabledPts = domainPoints.filter((p) => p.enabled !== false);
    const allowedIds = new Set(enabledPts.map((p) => p.id));

    if (!state._launchCheckedByDomain) state._launchCheckedByDomain = {};
    let checkedSet = state._launchCheckedByDomain[domain];
    if (!(checkedSet instanceof Set)) {
      checkedSet = new Set(enabledPts.slice(0, 3).map((p) => p.id));
      state._launchCheckedByDomain[domain] = checkedSet;
    } else {
      checkedSet = new Set([...checkedSet].filter((id) => allowedIds.has(id)));
      if (!checkedSet.size && enabledPts.length) checkedSet.add(enabledPts[0].id);
      state._launchCheckedByDomain[domain] = checkedSet;
    }
    if (!state._treeSearchByKey) state._treeSearchByKey = {};
    const searchKey = `launch:${domain}`;
    let searchKw = state._treeSearchByKey[searchKey] || "";
    let activeByPt = new Map();

    const buildLaunchTree = () =>
      buildDomainPointTreeHtml({
        domain,
        points: domainPoints,
        checkedIds: checkedSet,
        keyword: searchKw,
        editable: false,
        checkable: true,
        metaFormatter: (pt) => {
          if (pt.enabled === false) return `${pt.id} · 已停用`;
          const am = activeByPt.get(pt.id);
          const shortCode = am ? String(am.model_id || "").split("-").pop() : "";
          const tag = am && (am.strategy === "gbdt_tree" || am.model_type === "gbdt_tree") ? "GBDT " : "";
          return shortCode ? `${pt.id} · ${tag}生效模 ${shortCode}` : `${pt.id} · 在线兜底`;
        },
      });

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="points-workspace" id="launchWorkspace">
        <aside class="panel points-tree-panel" aria-label="${esc(domainMeta.shortLabel)}启动点位树">
          <div class="panel-head">
            <h2>${esc(domainMeta.shortLabel)}点位树 (<span id="launchPickedCnt">${checkedSet.size}</span>/${enabledPts.length})</h2>
            <div class="panel-head-actions">
              <button type="button" class="btn-link" id="launchSelAllBtn">全选</button>
              <button type="button" class="btn-link" id="launchClrAllBtn">清空</button>
            </div>
          </div>
          <div class="pt-tree-toolbar">
            <input id="launchTreeSearch" class="ctrl" type="search" value="${esc(searchKw)}" placeholder="搜索点位编号 / 名称 / SAMP">
          </div>
          <div class="pt-tree-scroll" id="launchTreeScroll">
            ${buildLaunchTree()}
          </div>
        </aside>

        <button type="button" class="points-col-resizer" id="launchColResizer" role="separator" aria-orientation="vertical" title="拖动调节左侧点位树宽度 · 双击复位"></button>

        <div class="points-main-col">
          <section class="panel compact-form-panel">
            <div class="panel-head" style="margin:0">
              <div class="seg-group" id="launchHorSeg">
                ${[
                  { id: "week_ahead", label: "周前 7d" },
                  { id: "day_ahead", label: "日前 24h" },
                  { id: "ultrashort", label: "日内 4h" },
                ].map((h) => `<button type="button" class="seg-btn ${(state.activeHorizon || "day_ahead") === h.id ? "active" : ""}" data-lh="${h.id}">${h.label}</button>`).join("")}
              </div>
              <div class="panel-head-actions">
                ${domain === "weather" ? `<select id="launchLocalCalSel" class="ctrl" style="width:136px" aria-label="本地微气象校准">
                  <option value="auto">微气象校准: 默认</option>
                  <option value="1">微气象校准: 启用</option>
                  <option value="0">微气象校准: 关闭</option>
                </select>` : ""}
                <select id="launchModelSel" class="ctrl" style="min-width:210px;max-width:290px" aria-label="推理模型">
                  <option value="">自动读取各点生效模型 (active)</option>
                </select>
                ${domain !== "weather" ? `<button type="button" class="btn" id="launchExportDispatchBtn" title="导出含 P10/P50/P90 与储能建议备用裕度的标准调度 CSV">调度 CSV</button>` : ""}
                <button type="button" class="btn btn-primary" id="launchExecBtn">▶ 启动预测 (${checkedSet.size})</button>
              </div>
            </div>
          </section>

          <div class="split-2">
            <section class="panel">
              <div class="panel-head">
                <h2 id="launchSchTitle">自动定时计划 (0)</h2>
                <button type="button" class="btn" id="launchAddSchBtn">＋ 新增定时</button>
              </div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>任务名称</th><th>点位</th><th>周期</th><th class="num">频率</th><th>状态</th><th>操作</th></tr></thead>
                  <tbody id="launchSchTbody"></tbody>
                </table>
              </div>
            </section>

            <section class="panel">
              <div class="panel-head"><h2 id="launchRunsTitle">近期执行记录 (0)</h2></div>
              <div class="table-wrap">
                <table class="data-table">
                  <thead><tr><th>点位</th><th>周期</th><th>使用模型</th><th>状态</th><th class="num">入库行</th><th>时间 / 操作</th></tr></thead>
                  <tbody id="launchRunsTbody"></tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>
    `;

    bindWorkspaceColResizer(document.getElementById("launchWorkspace"), document.getElementById("launchColResizer"));

    const syncLaunchPickedUI = () => {
      const cntEl = document.getElementById("launchPickedCnt");
      if (cntEl) cntEl.textContent = String(checkedSet.size);
      const execBtn = document.getElementById("launchExecBtn");
      if (execBtn) execBtn.textContent = `▶ 启动预测 (${checkedSet.size})`;
    };

    const redrawLaunchTree = () => {
      const scroll = document.getElementById("launchTreeScroll");
      if (!scroll) return;
      const prevTop = scroll.scrollTop;
      scroll.innerHTML = buildLaunchTree();
      scroll.scrollTop = prevTop;
      bindLaunchTreeEvents();
      syncLaunchPickedUI();
    };

    const bindLaunchTreeEvents = () => {
      const scroll = document.getElementById("launchTreeScroll");
      if (!scroll) return;
      getScopeGroupDefs(domain).forEach((grp) => {
        const gCb = scroll.querySelector(`[data-tree-grp-cb="${CSS.escape(grp.id)}"]`);
        if (!gCb) return;
        const items = (domain === "weather" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === grp.id)).filter((p) => p.enabled !== false);
        const picked = items.filter((p) => checkedSet.has(p.id)).length;
        gCb.checked = items.length > 0 && picked === items.length;
        gCb.indeterminate = picked > 0 && picked < items.length;
      });

      scroll.querySelectorAll("[data-tree-grp-cb]").forEach((cb) => {
        cb.addEventListener("click", (e) => e.stopPropagation());
        cb.addEventListener("change", () => {
          const gid = cb.dataset.treeGrpCb;
          const items = (domain === "weather" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === gid)).filter((p) => p.enabled !== false);
          items.forEach((p) => {
            if (cb.checked) checkedSet.add(p.id);
            else checkedSet.delete(p.id);
          });
          redrawLaunchTree();
        });
      });

      scroll.querySelectorAll("[data-tree-cb]").forEach((cb) => {
        cb.addEventListener("click", (e) => e.stopPropagation());
        cb.addEventListener("change", () => {
          const pid = cb.dataset.treeCb;
          if (!allowedIds.has(pid)) return;
          if (cb.checked) checkedSet.add(pid);
          else checkedSet.delete(pid);
          redrawLaunchTree();
        });
      });

      scroll.querySelectorAll("[data-tree-pt]").forEach((row) => {
        row.addEventListener("click", (e) => {
          if (e.target.closest("input")) return;
          const pid = row.dataset.treePt;
          if (!allowedIds.has(pid)) return;
          if (checkedSet.has(pid)) checkedSet.delete(pid);
          else checkedSet.add(pid);
          redrawLaunchTree();
        });
      });
    };
    bindLaunchTreeEvents();

    let launchSeq = 0;
    async function refreshLaunchData() {
      const mySeq = ++launchSeq;
      const horizon = state.activeHorizon || "day_ahead";
      const [runsRes, schRes, modelsRes] = await Promise.all([
        api.get("/api/runs?limit=60"),
        api.get("/api/schedules"),
        api.get(`/api/models?horizon=${encodeURIComponent(horizon)}&domain=${encodeURIComponent(domain)}&limit=100`),
      ]);
      if (ctx.isStale?.() || mySeq !== launchSeq) return;

      const runs = (runsRes.runs || []).filter((r) => (r.forecast_kind === backendKind || r.forecast_kind === "combined") && (!allowedIds.size || allowedIds.has(r.point_id)));
      const schedules = (schRes.schedules || []).filter((s) => {
        const kindOk = s.forecast_kind === backendKind || (domain !== "weather" && s.forecast_kind === "combined");
        if (!kindOk) return false;
        const pids = Array.isArray(s.point_ids) ? s.point_ids : [];
        return !pids.length || !allowedIds.size || pids.some((pid) => allowedIds.has(pid));
      });
      const availModels = (modelsRes.models || []).filter(
        (m) =>
          (m.target_kind === backendKind || m.target_kind === "combined") &&
          (!m.domain || m.domain === domain) &&
          m.artifact_exists !== false &&
          (!m.point_id || allowedIds.has(m.point_id))
      );
      const activeCount = availModels.filter((m) => m.is_active || m.status === "active").length;
      activeByPt = new Map();
      availModels.forEach((m) => {
        if ((m.is_active || m.status === "active") && m.point_id && !activeByPt.has(m.point_id)) {
          activeByPt.set(m.point_id, m);
        }
      });

      U().renderKpiStrip([
        { label: "库", value: domainMeta.dbName, tone: "accent" },
        { label: "可启动点位", value: String(enabledPts.length), tone: "ok" },
        { label: "已就绪模型", value: `${activeCount}/${availModels.length}`, tone: activeCount ? "ok" : "warn" },
        { label: "定时计划", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}` },
      ]);

      // 原地更新左侧树内点位生效模型元信息，不销毁树 DOM
      const scroll = document.getElementById("launchTreeScroll");
      if (scroll) {
        scroll.querySelectorAll("[data-tree-pt]").forEach((row) => {
          const pid = row.dataset.treePt;
          const pt = domainPoints.find((x) => x.id === pid);
          const metaEl = row.querySelector(".pt-tree-meta");
          if (!pt || !metaEl) return;
          if (pt.enabled === false) metaEl.textContent = `${pt.id} · 已停用`;
          else {
            const am = activeByPt.get(pt.id);
            const shortCode = am ? String(am.model_id || "").split("-").pop() : "";
            const tag = am && (am.strategy === "gbdt_tree" || am.model_type === "gbdt_tree") ? "GBDT " : "";
            metaEl.textContent = shortCode ? `${pt.id} · ${tag}生效模 ${shortCode}` : `${pt.id} · 在线兜底`;
          }
        });
      }

      const modelSel = document.getElementById("launchModelSel");
      if (modelSel) {
        const prevVal = modelSel.value;
        const phaseTxt = (m) => {
          const ph = m.hyperparams?.polar_season_phase || m.metrics?.data_quality?.polar_season_phase;
          return ph === "polar_day" ? "·极昼" : ph === "polar_night" ? "·极夜" : ph === "transition" ? "·过渡季" : "";
        };
        modelSel.innerHTML =
          `<option value="">自动读取各点生效模型 (active)</option>` +
          availModels
            .map((m) => `<option value="${esc(m.model_id)}">${m.is_active ? "★ " : ""}${esc(m.point_id || "通用")} · ${esc((m.model_id || "").slice(-10))} (${esc(m.model_name || m.strategy)}${phaseTxt(m)})</option>`)
            .join("");
        if (prevVal && availModels.some((m) => m.model_id === prevVal)) modelSel.value = prevVal;
      }

      const schTitle = document.getElementById("launchSchTitle");
      if (schTitle) schTitle.textContent = `自动定时计划 (${schedules.length})`;
      const schTbody = document.getElementById("launchSchTbody");
      if (schTbody) {
        schTbody.innerHTML =
          schedules
            .map((s) => {
              const ptsInDom = (Array.isArray(s.point_ids) ? s.point_ids : []).filter((pid) => !allowedIds.size || allowedIds.has(pid));
              const ptLabel = ptsInDom.length ? ptsInDom.join(",") : "—";
              return `<tr title="下次执行：${esc(U().fmtTs(s.next_run_at))}">
                <td><b>${esc(s.name)}</b></td>
                <td class="mono">${esc(ptLabel)}</td>
                <td>${esc(t(`horizon.${s.horizon}`))}</td>
                <td class="num">${s.cadence_minutes}m</td>
                <td><span class="pill ${s.enabled ? "ok" : "danger"}">${s.enabled ? "启用" : "停用"}</span></td>
                <td>
                  <button type="button" class="btn-link" data-run-sch="${esc(s.schedule_id)}">执行</button>
                  <button type="button" class="btn-link" data-tog-sch="${esc(s.schedule_id)}" data-en="${s.enabled ? "0" : "1"}">${s.enabled ? "停用" : "启用"}</button>
                  <button type="button" class="btn-link danger" data-del-sch="${esc(s.schedule_id)}">删除</button>
                </td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="6" class="empty-cell">暂无定时计划</td></tr>`;

        schTbody.querySelectorAll("[data-run-sch]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const sch = schedules.find((x) => x.schedule_id === btn.dataset.runSch);
            if (!sch) return;
            const pids = (Array.isArray(sch.point_ids) ? sch.point_ids : []).filter((pid) => !allowedIds.size || allowedIds.has(pid));
            if (!pids.length) { ctx.toast("该定时计划在当前域无可用点位", "warn"); return; }
            btn.disabled = true;
            try {
              const res = await api.post("/api/run", {
                point_ids: pids,
                horizon: sch.horizon || "day_ahead",
                kind: backendKind,
                domain,
                trigger: "manual",
              });
              const hits = (res.results || []).filter((r) => r.model_source === "artifact_file").length;
              ctx.toast(`已立即执行「${sch.name}」(${pids.length} 点 · 磁盘模型 ${hits}/${pids.length})`, "ok");
              refreshLaunchData();
            } catch (err) {
              ctx.toast(err.message, "error");
            } finally {
              btn.disabled = false;
            }
          });
        });
        schTbody.querySelectorAll("[data-tog-sch]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const sch = schedules.find((x) => x.schedule_id === btn.dataset.togSch);
            if (!sch) return;
            await api.post("/api/schedules", { ...sch, enabled: btn.dataset.en === "1" });
            ctx.toast("定时任务状态已更新", "ok");
            refreshLaunchData();
          });
        });
        schTbody.querySelectorAll("[data-del-sch]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const sid = btn.dataset.delSch;
            ctx.confirmDanger("确认删除定时任务", `确定要删除定时任务 ${sid} 吗？`, async () => {
              await api.del(`/api/schedules/${encodeURIComponent(sid)}`);
              ctx.toast("定时任务已删除", "ok");
              refreshLaunchData();
            });
          });
        });
      }

      const runsTitle = document.getElementById("launchRunsTitle");
      if (runsTitle) runsTitle.textContent = `近期执行记录 (${runs.length})`;
      const runsTbody = document.getElementById("launchRunsTbody");
      if (runsTbody) {
        runsTbody.innerHTML =
          runs
            .slice(0, 18)
            .map((r) => {
              const mCell = r.model_id
                ? `<span class="pill ok mono" title="${esc(r.model_id)} · ${esc(r.model_name || "")}">${esc(String(r.model_id).slice(-10))}</span>`
                : `<span class="pill" title="${esc(r.model_name || "在线基线")}">${esc(r.model_name || "在线兜底")}</span>`;
              const actionCell = r.status === "failed"
                ? `<button type="button" class="btn-link" data-retry-run="${esc(r.run_id)}">重试</button>`
                : U().fmtTs(r.finished_at || r.started_at);
              return `<tr title="${esc(r.run_id)}${r.error_message ? ` · 错误: ${r.error_message}` : ""}">
                <td><b>${esc(state.pointName(r.point_id))}</b></td>
                <td>${esc(t(`horizon.${r.horizon}`))}</td>
                <td>${mCell}</td>
                <td>${U().statusPill(r.status)}</td>
                <td class="num">${r.rows_written ?? 0}</td>
                <td class="num">${actionCell}</td>
              </tr>`;
            })
            .join("") || `<tr><td colspan="6" class="empty-cell">暂无执行记录</td></tr>`;

        runsTbody.querySelectorAll("[data-retry-run]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              await api.post("/api/run/retry", { run_id: btn.dataset.retryRun });
              ctx.toast(`已重试运行 ${btn.dataset.retryRun}`, "ok");
              refreshLaunchData();
            } catch (err) {
              ctx.toast(err.message, "error");
              btn.disabled = false;
            }
          });
        });
      }
    }

    document.getElementById("launchTreeSearch")?.addEventListener("input", (e) => {
      searchKw = e.target.value || "";
      state._treeSearchByKey[searchKey] = searchKw;
      redrawLaunchTree();
    });
    document.getElementById("launchSelAllBtn")?.addEventListener("click", () => {
      enabledPts.forEach((p) => checkedSet.add(p.id));
      redrawLaunchTree();
    });
    document.getElementById("launchClrAllBtn")?.addEventListener("click", () => {
      checkedSet.clear();
      redrawLaunchTree();
    });

    stage.querySelectorAll("#launchHorSeg [data-lh]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.activeHorizon === btn.dataset.lh) return;
        state.activeHorizon = btn.dataset.lh;
        stage.querySelectorAll("#launchHorSeg [data-lh]").forEach((b) => b.classList.toggle("active", b === btn));
        refreshLaunchData();
      });
    });
    document.getElementById("launchExportDispatchBtn")?.addEventListener("click", () => {
      const picked = [...checkedSet].filter((id) => allowedIds.has(id));
      const pid = picked[0] || state.selectedPoint || enabledPts[0]?.id || "P001";
      const h = state.activeHorizon || "day_ahead";
      window.open(`/api/dispatch-input?point_id=${encodeURIComponent(pid)}&horizon=${encodeURIComponent(h)}&format=csv`, "_blank");
    });

    document.getElementById("launchExecBtn")?.addEventListener("click", (e) => {
      const btn = e.currentTarget;
      const picked = [...checkedSet].filter((id) => allowedIds.has(id));
      if (!picked.length) { ctx.toast("请先在左侧点位树勾选至少 1 个预测点", "warn"); return; }
      const chosenModelId = document.getElementById("launchModelSel")?.value || "";
      const calVal = document.getElementById("launchLocalCalSel")?.value;
      const calParam = calVal === "1" ? { use_local_weather: true } : calVal === "0" ? { use_local_weather: false } : {};
      const run = async () => {
        try {
          const res = await api.post("/api/run", {
            point_ids: picked,
            horizon: state.activeHorizon || "day_ahead",
            kind: backendKind,
            domain,
            trigger: "manual",
            ...(chosenModelId ? { model_id: chosenModelId } : {}),
            ...calParam,
          });
          const fileHits = (res.results || []).filter((r) => r.model_source === "artifact_file").length;
          ctx.toast(`已完成 ${picked.length} 点计算（加载模型文件 ${fileHits}/${picked.length}）`, "ok");
          refreshLaunchData();
        } catch (err) {
          ctx.toast(err.message, "error");
        }
      };
      if (ctx.withLoading) ctx.withLoading(btn, run); else run();
    });
    document.getElementById("launchAddSchBtn")?.addEventListener("click", () => {
      ctx.openScheduleModal(state.activeHorizon || "day_ahead", backendKind, enabledPts, () => refreshLaunchData());
    });

    await refreshLaunchData();
  }

  window.ForecastModelingViews = {
    renderDomainPoints,
    renderDomainTraining,
    renderDomainLaunch,
  };
})();
