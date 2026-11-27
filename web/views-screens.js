/* 5 大核心业务模块专属大屏主页面：
 * 1. pointsScreen      预测点定义 · 大屏主页面（南极微网气象→源/荷拓扑图 + 双环图 + 容量棒图）
 * 2. trainingScreen    模型训练 · 大屏主页面（4 模型精度柱图 + 覆盖/成功率双表盘 + 模型榜单）
 * 3. launchScreen      算法启动 · 大屏主页面（四尺度频次堆叠柱图 + 调度成功率双表盘 + 周期发布矩阵）
 * 4. monitorScreen     实时监视 · 大屏主页面（全站四线主曲线 + 三尺度合格率仪表 + 多点实时卡片墙）
 * 5. evaluationScreen  预测评价 · 大屏主页面（加权平均增益主曲线 + 合格率/散点诊断 + 精度对比棒图）
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const D = () => window.ForecastDashboardViews;
  const I = () => window.ForecastI18n;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) => String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));
  const num = (v, d = 1) => C().fmtNum(v, d);

  function renderPointTopologySvg(svg, points) {
    if (!svg) return;
    const p = C().palette();
    const NS = "http://www.w3.org/2000/svg";
    const W = 760, H = 250;
    svg.replaceChildren();
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const add = (tag, attrs = {}, txt) => {
      const n = document.createElementNS(NS, tag);
      for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
      if (txt !== undefined) n.textContent = String(txt);
      svg.append(n);
      return n;
    };

    const weatherPts = points.filter((x) => x.domain === "weather");
    const renPts = points.filter((x) => x.domain === "renewable" || x.domain === "mixed");
    const loadPts = points.filter((x) => x.domain === "load");

    const cols = [
      { title: "独立气象地点 (输入条件)", x: 110, items: weatherPts, color: p.c1 },
      { title: "新能源预测点 (全网/组合/单机)", x: 380, items: renPts, color: p.c3 },
      { title: "负荷预测点 (全网/组合/单机)", x: 645, items: loadPts, color: p.c2 },
    ];

    const posMap = new Map();
    cols.forEach((col) => {
      add("text", { x: col.x, y: 18, fill: p.axis, "font-size": 11, "font-weight": 600, "text-anchor": "middle" }, col.title);
      const count = Math.max(col.items.length, 1);
      const gap = (H - 46) / count;
      col.items.forEach((pt, idx) => {
        const y = 36 + gap * idx + gap / 2;
        posMap.set(pt.id, { x: col.x, y, color: col.color, pt });
      });
    });

    // 绘制气象预测结果 -> 新能源/负荷预测点的输入流向连线
    points.forEach((pt) => {
      if (pt.weather_point_id && posMap.has(pt.weather_point_id) && posMap.has(pt.id)) {
        const from = posMap.get(pt.weather_point_id);
        const to = posMap.get(pt.id);
        const mx = (from.x + to.x) / 2;
        add("path", {
          d: `M ${from.x + 82} ${from.y} C ${mx} ${from.y}, ${mx} ${to.y}, ${to.x - 82} ${to.y}`,
          fill: "none", stroke: p.accent, "stroke-width": 1.5, "stroke-opacity": 0.58, "stroke-dasharray": "5 5", class: "topo-flow-link",
        });
      }
    });

    // 绘制极光冰晶节点卡片
    posMap.forEach(({ x, y, color, pt }) => {
      const g = add("g", { class: "topo-node", style: "cursor:pointer" });
      g.dataset.topoPt = pt.id;
      const rect = document.createElementNS(NS, "rect");
      Object.entries({ x: x - 82, y: y - 16, width: 164, height: 32, rx: 8, fill: p.labelBg, stroke: color, "stroke-width": 1.3 }).forEach(([k, v]) => rect.setAttribute(k, v));
      g.append(rect);
      const dot = document.createElementNS(NS, "circle");
      Object.entries({ cx: x - 70, cy: y, r: 4, fill: pt.enabled ? color : p.danger }).forEach(([k, v]) => dot.setAttribute(k, v));
      g.append(dot);
      const t1 = document.createElementNS(NS, "text");
      Object.entries({ x: x - 60, y: y - 1, fill: p.text, "font-size": 10.5, "font-weight": 600 }).forEach(([k, v]) => t1.setAttribute(k, v));
      t1.textContent = `${pt.id} ${pt.name.slice(0, 8)}`;
      g.append(t1);
      const t2 = document.createElementNS(NS, "text");
      Object.entries({ x: x - 60, y: y + 11, fill: p.axis, "font-size": 9 }).forEach(([k, v]) => t2.setAttribute(k, v));
      t2.textContent = `${t(`scope.${pt.scope_level || "grid"}`)} · ${pt.active_model_count || 0}模`;
      g.append(t2);
    });
  }

  /* ==================== 1. 预测点定义 · 大屏主页面 ==================== */
  async function renderPointsScreen(ctx) {
    const { state, navigate } = ctx;
    const pts = state.points || [];
    const totalRen = pts.reduce((s, p) => s + Number(p.pv || 0) + Number(p.wind || 0), 0);
    const totalLoad = pts.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
    const linkedRate = pts.length ? (pts.filter((p) => p.weather_point_id || p.domain === "weather").length / pts.length) * 100 : 100;

    D().renderKpiStrip([
      { label: "独立预测点总数", value: String(pts.length), tone: "accent" },
      { label: "气象地点", value: String(pts.filter((p) => p.domain === "weather").length), tone: "ok" },
      { label: "全网 / 组合 / 单机", value: `${pts.filter((p) => p.scope_level === "grid").length} / ${pts.filter((p) => p.scope_level === "group").length} / ${pts.filter((p) => p.scope_level === "unit").length}` },
      { label: "新能源总装机", value: num(totalRen, 0), unit: "kW", tone: "ok" },
      { label: "额定负荷合计", value: num(totalLoad, 0), unit: "kW" },
      { label: "气象输入联动率", value: `${num(linkedRate, 0)}%`, tone: "accent" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>南极考察站独立预测点拓扑（气象 → 新能源 / 负荷输入链路）</h2>
            <button type="button" class="btn btn-primary" data-go="/points">进入预测点定义操作台 →</button>
          </div>
          <svg class="chart-svg" id="ptScreenTopoSvg"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>点位业务域与粒度结构分布</h2>
            <span class="pill ok">五独立体系就绪</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box">
              <h3>按业务域占比</h3>
              <svg class="chart-svg" id="ptScreenDomDonut"></svg>
            </div>
            <div class="sub-card-box">
              <h3>按预测粒度占比</h3>
              <svg class="chart-svg" id="ptScreenScopeDonut"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:0.85 1 0">
            <h3>气象联动覆盖率</h3>
            <svg class="chart-svg" id="ptScreenLinkGauge"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>各独立预测点装机 / 额定负荷对比 (kW)</h2>
            <span class="pill">光伏 · 风电 · 负荷</span>
          </div>
          <svg class="chart-svg" id="ptScreenCapBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>单点三尺度模型就绪概览</h2>
            <button type="button" class="btn-link" data-go="/points">配置三尺度模型 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>点位</th><th>粒度</th><th>气象输入</th><th class="num">模型数</th><th class="num">运行次</th><th>状态</th></tr></thead>
              <tbody>
                ${pts
                  .map(
                    (pt) => `<tr style="cursor:pointer" data-pick-go="${esc(pt.id)}">
                      <td><b>${esc(pt.name)}</b> <small style="color:var(--text-secondary)">${esc(pt.id)}</small></td>
                      <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
                      <td>${pt.weather_point_id ? `<span class="pill ok">${esc(pt.weather_point_id)}</span>` : "NWP+本地"}</td>
                      <td class="num">${pt.active_model_count ?? 0}</td>
                      <td class="num">${pt.run_count ?? 0}</td>
                      <td><span class="pill ${pt.enabled ? "ok" : "danger"}">${esc(t(pt.enabled ? "status.enabled" : "status.disabled"))}</span></td>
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
    renderPointTopologySvg(document.getElementById("ptScreenTopoSvg"), pts);
    C().renderDonut(document.getElementById("ptScreenDomDonut"), [
      { label: "气象", value: pts.filter((x) => x.domain === "weather").length, unit: "点", color: p.c1 },
      { label: "新能源", value: pts.filter((x) => x.domain === "renewable" || x.domain === "mixed").length, unit: "点", color: p.c3 },
      { label: "负荷", value: pts.filter((x) => x.domain === "load").length, unit: "点", color: p.c2 },
    ], { centerLabel: "点" });
    C().renderDonut(document.getElementById("ptScreenScopeDonut"), [
      { label: "全网", value: pts.filter((x) => x.scope_level === "grid").length, unit: "点", color: p.c1 },
      { label: "组合", value: pts.filter((x) => x.scope_level === "group").length, unit: "点", color: p.c3 },
      { label: "单机", value: pts.filter((x) => x.scope_level === "unit").length, unit: "点", color: p.c5 },
    ], { centerLabel: "粒度" });
    C().renderGauge(document.getElementById("ptScreenLinkGauge"), linkedRate, { unit: "%", label: "气象输入联动", color: p.ok });
    C().renderCompareBars(
      document.getElementById("ptScreenCapBars"),
      pts.filter((x) => x.domain !== "weather").map((x) => ({
        label: `${x.id} ${x.name.slice(0, 7)}`,
        value: Number(x.pv || 0) + Number(x.wind || 0) + Number(x.load_capacity_kw || 0),
        highlight: x.scope_level === "grid",
      })),
      { width: 620, height: 200, digits: 0, unit: "kW" }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-pick-go]").forEach((tr) => tr.addEventListener("click", () => { state.selectedPoint = tr.dataset.pickGo; navigate("/points"); }));
    stage.querySelectorAll("[data-topo-pt]").forEach((g) => g.addEventListener("click", () => { state.selectedPoint = g.dataset.topoPt; navigate("/points"); }));
  }

  /* ==================== 2. 模型训练 · 大屏主页面 ==================== */
  async function renderTrainingScreen(ctx) {
    const { state, api, navigate } = ctx;
    const [modelsRes, trnRes, updRes, cmp] = await Promise.all([
      api.get("/api/models?limit=100"),
      api.get("/api/training-runs?limit=60"),
      api.get("/api/model-updates?limit=40"),
      api.post("/api/ensemble/compare", { point_id: state.selectedPoint, horizon: state.activeHorizon, domain: state.activeDomain === "all" ? "renewable" : state.activeDomain }),
    ]);
    const models = modelsRes.models || [];
    const trns = trnRes.training_runs || [];
    const upds = updRes.updates || [];
    const okRate = trns.length ? (trns.filter((x) => x.status === "success").length / trns.length) * 100 : 100;
    const coveredPts = new Set(models.map((m) => m.point_id)).size;
    const covRate = state.points.length ? Math.min(100, (coveredPts / state.points.length) * 100) : 0;

    D().renderKpiStrip([
      { label: "已训模型版本", value: String(models.length), tone: "accent" },
      { label: "训练成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "滚动修正次", value: String(upds.length) },
      { label: "多模型候选", value: "4 策略 + 加权", tone: "ok" },
      { label: "气象训练源", value: "NWP + 本地微气象" },
      { label: "新能源去污", value: "未知限电上包络", tone: "accent" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>同预测点 4 种候选模型 vs 加权集成精度对比 (${esc(state.pointName(state.selectedPoint))})</h2>
            <button type="button" class="btn btn-primary" data-go="/training">进入模型训练操作台 →</button>
          </div>
          <svg class="chart-svg" id="trnScreenCmpCols"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>训练质量与点位覆盖仪表</h2>
            <span class="pill ok">离线训练 + 滚动修正</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box">
              <h3>训练任务成功率</h3>
              <svg class="chart-svg" id="trnScreenOkGauge"></svg>
            </div>
            <div class="sub-card-box">
              <h3>独立点模型覆盖率</h3>
              <svg class="chart-svg" id="trnScreenCovGauge"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>按策略分布的模型版本数</h3>
            <svg class="chart-svg" id="trnScreenStratDonut"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>各模型验证 RMSE 横向对比（越低越优）</h2>
            <span class="pill accent">${esc(t(`horizon.${state.activeHorizon}`))}</span>
          </div>
          <svg class="chart-svg" id="trnScreenRmseBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>最新模型版本榜单</h2>
            <button type="button" class="btn-link" data-go="/training">批量预训练 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>版本</th><th>预测点</th><th>策略</th><th>周期</th><th>状态</th></tr></thead>
              <tbody>
                ${models
                  .slice(0, 9)
                  .map(
                    (m) => `<tr>
                      <td class="num">${esc(m.version)}</td>
                      <td>${esc(state.pointName(m.point_id))}</td>
                      <td><b>${esc(m.model_type)}</b></td>
                      <td>${esc(t(`horizon.${m.horizon}`))}</td>
                      <td><span class="pill ${m.status === "active" ? "ok" : "danger"}">${esc(m.status)}</span></td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="5" class="empty-cell">暂无已持久化模型，点击右上角进入操作台一键训练</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    const cModels = cmp.models || [];
    const ensM = cmp.ensemble || {};
    C().renderColumnChart(
      document.getElementById("trnScreenCmpCols"),
      [...cModels.map((m) => m.name.slice(0, 6)), "★加权集成"],
      [
        { label: "MAE", color: p.c1, values: [...cModels.map((m) => m.metrics?.mae || 0), ensM.metrics?.mae || 0] },
        { label: "RMSE", color: p.c2, values: [...cModels.map((m) => m.metrics?.rmse || 0), ensM.metrics?.rmse || 0] },
      ],
      { width: 640, height: 225, unit: "误差" }
    );
    C().renderGauge(document.getElementById("trnScreenOkGauge"), okRate, { unit: "%", label: "成功率", color: p.ok });
    C().renderGauge(document.getElementById("trnScreenCovGauge"), covRate, { unit: "%", label: `${coveredPts}/${state.points.length} 点`, color: p.c1 });
    C().renderDonut(document.getElementById("trnScreenStratDonut"), [
      { label: "混合岭回归", value: models.filter((m) => String(m.model_type).includes("hybrid")).length || 1, unit: "版", color: p.c1 },
      { label: "基线/相似日", value: models.filter((m) => String(m.model_type).includes("baseline") || String(m.model_type).includes("seasonal")).length || 1, unit: "版", color: p.c3 },
      { label: "非线性增强", value: models.filter((m) => String(m.model_type).includes("nonlinear")).length || 1, unit: "版", color: p.c5 },
    ], { centerLabel: "模型" });
    C().renderCompareBars(
      document.getElementById("trnScreenRmseBars"),
      [
        ...cModels.map((m) => ({ label: m.name, value: m.metrics?.rmse || 0 })),
        { label: "★ 加权平均集成", value: ensM.metrics?.rmse || 0, highlight: true },
      ],
      { width: 620, height: 195, digits: 3 }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
  }

  /* ==================== 3. 算法启动 · 大屏主页面 ==================== */
  async function renderLaunchScreen(ctx) {
    const { state, api, navigate, refresh } = ctx;
    const [runsRes, schRes, ov] = await Promise.all([
      api.get("/api/runs?limit=120"),
      api.get("/api/schedules"),
      api.get(`/api/overview?scope=system&domain=all&point_id=${encodeURIComponent(state.selectedPoint)}`),
    ]);
    const runs = runsRes.runs || [];
    const schedules = schRes.schedules || [];
    const okCnt = runs.filter((r) => r.status === "success").length;
    const okRate = runs.length ? (okCnt / runs.length) * 100 : 100;
    const schOnRate = schedules.length ? (schedules.filter((s) => s.enabled).length / schedules.length) * 100 : 100;

    D().renderKpiStrip([
      { label: "累计启动次数", value: String(runs.length), tone: "accent" },
      { label: "任务成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "自动调度启用", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}`, tone: "ok" },
      { label: "周前就绪", value: ov.modules?.week_ahead?.run_id ? "已就绪" : "待启动", tone: "accent" },
      { label: "日前就绪", value: ov.modules?.day_ahead?.run_id ? "已就绪" : "待启动", tone: "ok" },
      { label: "日内就绪", value: ov.modules?.intraday?.run_id ? "已就绪" : "待启动", tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>四尺度调度预测执行频次统计</h2>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="launchScreenAllBtn">⚡ 一键全周期启动</button>
              <button type="button" class="btn btn-primary" data-go="/launch">进入算法启动操作台 →</button>
            </div>
          </div>
          <svg class="chart-svg" id="launchScreenCols"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>调度任务可靠性监控</h2>
            <span class="pill ok">多线程并行执行引擎</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box">
              <h3>任务执行成功率</h3>
              <svg class="chart-svg" id="launchScreenOkGauge"></svg>
            </div>
            <div class="sub-card-box">
              <h3>自动调度在线率</h3>
              <svg class="chart-svg" id="launchScreenSchGauge"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>触发来源构成</h3>
            <svg class="chart-svg" id="launchScreenTrigDonut"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三大调度周期发布态势</h2>
            <span class="pill accent">15 min 标准对齐输入</span>
          </div>
          <div class="module-cards-3">
            ${[
              { k: "week_ahead", title: "周前调度 (7d)", color: "var(--chart-c1)" },
              { k: "day_ahead", title: "日前调度 (24h)", color: "var(--chart-c3)" },
              { k: "intraday", title: "日内调度 (4h/1h)", color: "var(--chart-c2)" },
            ]
              .map((m) => {
                const md = ov.modules?.[m.k] || {};
                const ms = md.summary || {};
                return `<article class="drill-card" data-go="/launch">
                  <div class="drill-card-head"><strong>${m.title}</strong><span class="pill ok">${md.run_count || 0} 次</span></div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>最新运行</span><b>${md.run_id ? esc(md.run_id.slice(-7)) : "—"}</b></div>
                    <div class="drill-metric"><span>输出点数</span><b>${ms.count ?? 0}</b></div>
                    <div class="drill-metric"><span>新能源峰</span><b>${num(ms.peak_renewable_kw, 0)} kW</b></div>
                    <div class="drill-metric"><span>负荷峰值</span><b>${num(ms.peak_load_kw, 0)} kW</b></div>
                  </div>
                  ${C().sparklineSvg((ov.series || []).slice(0, 24).map((r) => r.renewable_power_kw), m.color)}
                </article>`;
              })
              .join("")}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>自动定时任务队列</h2>
            <button type="button" class="btn-link" data-go="/launch">管理定时任务 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>任务名</th><th>周期</th><th class="num">频率</th><th>状态</th></tr></thead>
              <tbody>
                ${schedules
                  .map(
                    (s) => `<tr>
                      <td><b>${esc(s.name)}</b></td>
                      <td>${esc(t(`horizon.${s.horizon}`))}</td>
                      <td class="num">${s.cadence_minutes}m</td>
                      <td><span class="pill ${s.enabled ? "ok" : "danger"}">${esc(t(s.enabled ? "status.enabled" : "status.disabled"))}</span></td>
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
    const hKeys = ["week_ahead", "day_ahead", "ultrashort", "hour_ahead"];
    C().renderColumnChart(
      document.getElementById("launchScreenCols"),
      ["周前 7d", "日前 24h", "日内 4h", "小时前 1h"],
      [
        { label: "成功", color: p.ok, values: hKeys.map((h) => runs.filter((r) => r.horizon === h && r.status === "success").length) },
        { label: "其他", color: p.warn, values: hKeys.map((h) => runs.filter((r) => r.horizon === h && r.status !== "success").length) },
      ],
      { width: 640, height: 225, stacked: true, unit: "次" }
    );
    C().renderGauge(document.getElementById("launchScreenOkGauge"), okRate, { unit: "%", label: "成功率", color: p.ok });
    C().renderGauge(document.getElementById("launchScreenSchGauge"), schOnRate, { unit: "%", label: "在线率", color: p.c1 });
    C().renderDonut(document.getElementById("launchScreenTrigDonut"), [
      { label: "人工", value: runs.filter((r) => r.trigger_type === "manual").length, unit: "次", color: p.c1 },
      { label: "定时", value: runs.filter((r) => r.trigger_type === "scheduled").length, unit: "次", color: p.c3 },
      { label: "基线/API", value: runs.filter((r) => r.trigger_type === "seed" || r.trigger_type === "api").length, unit: "次", color: p.c5 },
    ], { centerLabel: "触发" });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    document.getElementById("launchScreenAllBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: [state.selectedPoint], horizon: state.activeHorizon, kind: "combined", trigger: "manual" });
        ctx.toast("已触发调度预测", "ok");
        await refresh();
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
  }

  /* ==================== 4. 实时监视 · 大屏主页面 ==================== */
  async function renderMonitorScreen(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((x) => x.id === state.selectedPoint) || state.points[0];
    const [monToday, monMonth, monYear] = await Promise.all([
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=today`),
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=this_month`),
      api.get(`/api/realtime-monitor?point_id=${encodeURIComponent(pt.id)}&window_mode=this_year`),
    ]);
    const mI = monToday.metrics?.intraday || {};
    const mD = monToday.metrics?.day_ahead || {};
    const mW = monToday.metrics?.week_ahead || {};
    const rows = monToday.series || [];
    const unit = monToday.unit || "";

    D().renderKpiStrip([
      { label: "当前监视主点", value: monToday.point_name, tone: "accent" },
      { label: "实时值", value: num(monToday.latest?.actual, 2), unit, tone: "ok" },
      { label: "日内合格率", value: `${num(mI.pass_rate, 1)}%`, tone: "ok" },
      { label: "日前合格率", value: `${num(mD.pass_rate, 1)}%`, tone: "accent" },
      { label: "周前合格率", value: `${num(mW.pass_rate, 1)}%`, tone: "warn" },
      { label: "当日 / 当月 / 当年 日内MAE", value: `${num(mI.mae, 2)} / ${num(monMonth.metrics?.intraday?.mae, 2)} / ${num(monYear.metrics?.intraday?.mae, 2)}`, unit },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>四线同图实时监视大屏（周前 · 日前短期 · 日内超短期 · 实时值）</h2>
            <button type="button" class="btn btn-primary" data-go="/realtime-monitor">进入 8 维度精细监视 →</button>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items">
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--ok)"></i>实时值</span>
                <span class="chart-legend-item"><i class="legend-swatch" style="background:var(--chart-c1)"></i>日内超短期</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c2)"></i>日前短期</span>
                <span class="chart-legend-item"><i class="legend-swatch dashed" style="color:var(--chart-c5)"></i>周前预测</span>
              </div>
              <span class="chart-readout" id="monScrReadout">—</span>
            </div>
            <svg class="chart-svg" id="monScrFourChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>三尺度实时合格率 & 多时间尺度误差对比</h2>
            <span class="pill ok">当日 / 当月 / 当年</span>
          </div>
          <div class="visual-row-3" style="flex:0 0 116px">
            <div class="sub-card-box"><h3>日内超短期</h3><svg class="chart-svg" id="monScrG1"></svg></div>
            <div class="sub-card-box"><h3>日前短期</h3><svg class="chart-svg" id="monScrG2"></svg></div>
            <div class="sub-card-box"><h3>周前预测</h3><svg class="chart-svg" id="monScrG3"></svg></div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:1 1 0">
            <h3>当日 / 当月 / 当年 三尺度 MAE 对比 (${esc(unit)})</h3>
            <svg class="chart-svg" id="monScrTimeCols"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>全站独立预测点实时监视卡片墙</h2>
            <span class="pill">点击任一点进入四线对比</span>
          </div>
          <div class="module-cards-3">
            ${(() => {
              const pool = state.pointsForDomain(state.activeDomain || "all");
              const picked = [
                pool.find((x) => x.domain === "mixed" || x.domain === "renewable"),
                pool.find((x) => x.domain === "load"),
                pool.find((x) => x.domain === "weather"),
              ].filter(Boolean);
              for (const cand of pool) {
                if (picked.length >= 3) break;
                if (!picked.some((p) => p.id === cand.id)) picked.push(cand);
              }
              return picked.slice(0, 3).map(
                (x, i) => `<article class="drill-card" data-watch-id="${esc(x.id)}">
                  <div class="drill-card-head"><strong>${esc(x.name)}</strong><span class="pill accent">${esc(t(`scope.${x.scope_level || "grid"}`))}</span></div>
                  <div class="drill-metrics">
                    <div class="drill-metric"><span>业务域 / 编号</span><b>${esc(t(`domain.${x.domain || "mixed"}`))} · ${esc(x.id)}</b></div>
                    <div class="drill-metric"><span>气象输入 / 容量</span><b>${x.weather_point_id ? esc(x.weather_point_id) : "自观测"}${Number(x.pv) + Number(x.wind) > 0 ? ` · ${num(Number(x.pv) + Number(x.wind), 0)}kW` : Number(x.load_capacity_kw) > 0 ? ` · ${num(x.load_capacity_kw, 0)}kW` : ""}</b></div>
                  </div>
                  ${C().sparklineSvg(rows.slice(i * 8, i * 8 + 28).map((r) => r.actual), ["var(--ok)", "var(--chart-c1)", "var(--chart-c2)"][i % 3])}
                  <div class="drill-card-foot"><span>四线对比 · 8 维误差</span><span style="color:var(--accent)">进入监视 →</span></div>
                </article>`
              ).join("");
            })()}
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>当日三尺度误差收敛汇总</h2>
            <button type="button" class="btn-link" data-go="/realtime-monitor">指定时刻/日期/月/年 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>预测尺度</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">nMAE%</th><th class="num">R²</th><th class="num">合格率%</th></tr></thead>
              <tbody>
                <tr class="selected"><td><span class="pill ok">日内超短期</span></td><td class="num"><b>${num(mI.mae, 3)}</b></td><td class="num"><b>${num(mI.rmse, 3)}</b></td><td class="num">${num(mI.nmae, 2)}</td><td class="num">${num(mI.r2, 3)}</td><td class="num"><b>${num(mI.pass_rate, 1)}%</b></td></tr>
                <tr><td><span class="pill accent">日前短期</span></td><td class="num">${num(mD.mae, 3)}</td><td class="num">${num(mD.rmse, 3)}</td><td class="num">${num(mD.nmae, 2)}</td><td class="num">${num(mD.r2, 3)}</td><td class="num">${num(mD.pass_rate, 1)}%</td></tr>
                <tr><td><span class="pill warn">周前预测</span></td><td class="num">${num(mW.mae, 3)}</td><td class="num">${num(mW.rmse, 3)}</td><td class="num">${num(mW.nmae, 2)}</td><td class="num">${num(mW.r2, 3)}</td><td class="num">${num(mW.pass_rate, 1)}%</td></tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderLineChart(document.getElementById("monScrFourChart"), rows, [
      { key: "actual", label: "实时值", unit, color: p.ok, width: 2.6, area: true },
      { key: "intraday", label: "日内", unit, color: p.c1, width: 2.0 },
      { key: "day_ahead", label: "日前", unit, color: p.c2, width: 1.7, dashed: true },
      { key: "week_ahead", label: "周前", unit, color: p.c5, width: 1.5, dashed: true },
    ], { width: 900, height: 245, readoutEl: document.getElementById("monScrReadout") });
    C().renderGauge(document.getElementById("monScrG1"), mI.pass_rate ?? 0, { unit: "%", label: "日内", color: p.ok });
    C().renderGauge(document.getElementById("monScrG2"), mD.pass_rate ?? 0, { unit: "%", label: "日前", color: p.c1 });
    C().renderGauge(document.getElementById("monScrG3"), mW.pass_rate ?? 0, { unit: "%", label: "周前", color: p.c2 });
    C().renderColumnChart(
      document.getElementById("monScrTimeCols"),
      ["当日", "当月", "当年"],
      [
        { label: "日内", color: p.ok, values: [mI.mae || 0, monMonth.metrics?.intraday?.mae || 0, monYear.metrics?.intraday?.mae || 0] },
        { label: "日前", color: p.c1, values: [mD.mae || 0, monMonth.metrics?.day_ahead?.mae || 0, monYear.metrics?.day_ahead?.mae || 0] },
        { label: "周前", color: p.c2, values: [mW.mae || 0, monMonth.metrics?.week_ahead?.mae || 0, monYear.metrics?.week_ahead?.mae || 0] },
      ],
      { width: 460, height: 130, unit }
    );

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
    stage.querySelectorAll("[data-watch-id]").forEach((el) => el.addEventListener("click", () => { state.selectedPoint = el.dataset.watchId; navigate("/realtime-monitor"); }));
  }

  /* ==================== 5. 预测评价 · 大屏主页面 ==================== */
  async function renderEvaluationScreen(ctx) {
    const { state, api, navigate } = ctx;
    const pt = state.points.find((x) => x.id === state.selectedPoint) || state.points[0];
    const domain = pt?.domain === "weather" ? "weather" : pt?.domain === "load" ? "load" : "renewable";
    const [cmp, evalRes] = await Promise.all([
      api.post("/api/ensemble/compare", { point_id: pt.id, horizon: state.activeHorizon, domain }),
      api.get("/api/evaluations?limit=50"),
    ]);
    const models = cmp.models || [];
    const ens = cmp.ensemble || {};
    const em = ens.metrics || {};
    const evals = evalRes.evaluations || [];

    D().renderKpiStrip([
      { label: "评价主点", value: pt.name, tone: "accent" },
      { label: "加权平均 MAE", value: num(em.mae, 3), tone: "ok" },
      { label: "加权平均 RMSE", value: num(em.rmse, 3) },
      { label: "决定系数 R²", value: num(em.r2, 3), tone: "ok" },
      { label: "集成合格率", value: `${num(em.pass_rate, 1)}%`, tone: "ok" },
      { label: "参与集成模型", value: `${models.length} 种` },
      { label: "评价总记录", value: String(evals.length) },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sys">
        <section class="panel">
          <div class="panel-head">
            <h2>多模型横向对比 & 加权平均集成融合曲线</h2>
            <button type="button" class="btn btn-primary" data-go="/evaluation">进入定权与滚动修正操作台 →</button>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="evScrLegend"></div>
              <span class="chart-readout" id="evScrReadout">—</span>
            </div>
            <svg class="chart-svg" id="evScrMainChart"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>集成合格率 & 预测-实测相关性散点诊断</h2>
            <span class="pill ok">y = x 理想基准线</span>
          </div>
          <div class="visual-row-2">
            <div class="sub-card-box" style="flex:0.75 1 0">
              <h3>集成调度合格率</h3>
              <svg class="chart-svg" id="evScrPassGauge"></svg>
            </div>
            <div class="sub-card-box" style="flex:1.25 1 0">
              <h3>预测 vs 实测散点图</h3>
              <svg class="chart-svg" id="evScrScatter"></svg>
            </div>
          </div>
          <div class="sub-card-box" style="margin-top:6px;flex:0.9 1 0">
            <h3>验证窗口正负残差分布</h3>
            <svg class="chart-svg" id="evScrResidual"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>单模型 vs 加权平均 RMSE 对比棒图</h2>
            <span class="pill accent">自动 1/RMSE 权重</span>
          </div>
          <svg class="chart-svg" id="evScrBars"></svg>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>多模型权重与误差排行</h2>
            <button type="button" class="btn-link" data-go="/evaluation">调节权重并发布 →</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>模型</th><th class="num">权重</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">R²</th><th class="num">合格率</th></tr></thead>
              <tbody>
                ${models
                  .map(
                    (m) => `<tr>
                      <td><b>${esc(m.name)}</b></td>
                      <td class="num">${num(m.weight * 100, 0)}%</td>
                      <td class="num">${num(m.metrics?.mae, 3)}</td>
                      <td class="num">${num(m.metrics?.rmse, 3)}</td>
                      <td class="num">${num(m.metrics?.r2, 3)}</td>
                      <td class="num">${num(m.metrics?.pass_rate, 1)}%</td>
                    </tr>`
                  )
                  .join("")}
                <tr class="selected">
                  <td><b>★ 多模型加权平均集成</b></td>
                  <td class="num"><b>100%</b></td>
                  <td class="num"><b>${num(em.mae, 3)}</b></td>
                  <td class="num"><b>${num(em.rmse, 3)}</b></td>
                  <td class="num"><b>${num(em.r2, 3)}</b></td>
                  <td class="num"><b>${num(em.pass_rate, 1)}%</b></td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    const target = cmp.primary_target;
    const mColors = [p.c1, p.c5, p.c2, p.c6];
    const merged = (ens.series || []).map((row, idx) => {
      const it = { timestamp: row.timestamp, ensemble: row[target] };
      models.forEach((m) => { it[m.strategy] = m.series?.[idx]?.[target]; });
      return it;
    });
    const specs = [
      ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit: "", color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
      { key: "ensemble", label: "★ 加权平均集成", unit: "", color: p.ok, width: 2.8, area: true },
    ];
    document.getElementById("evScrLegend").innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("");
    C().renderLineChart(document.getElementById("evScrMainChart"), merged, specs, { width: 900, height: 245, readoutEl: document.getElementById("evScrReadout") });
    C().renderGauge(document.getElementById("evScrPassGauge"), em.pass_rate ?? 0, { unit: "%", label: "合格率", color: p.ok });
    C().renderScatterChart(document.getElementById("evScrScatter"), cmp.validation_scatter || [], { width: 320, height: 145 });
    C().renderResidualBarChart(document.getElementById("evScrResidual"), cmp.validation_scatter || [], { width: 460, height: 115 });
    C().renderCompareBars(document.getElementById("evScrBars"), [
      ...models.map((m) => ({ label: m.name, value: m.metrics?.rmse || 0 })),
      { label: "★ 加权平均集成", value: em.rmse || 0, highlight: true },
    ], { width: 620, height: 195, digits: 3 });

    stage.querySelectorAll("[data-go]").forEach((b) => b.addEventListener("click", () => navigate(b.dataset.go)));
  }

  window.ForecastModuleScreens = {
    points: renderPointsScreen,
    training: renderTrainingScreen,
    launch: renderLaunchScreen,
    monitor: renderMonitorScreen,
    evaluation: renderEvaluationScreen,
  };
})();
