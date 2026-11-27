/* 8 大主目录功能页渲染器（除主页面与实时监视外的 6 大独立业务模块）：
 * 1. points     预测点定义（全网/组合/单机/气象多地点独立台账 + 单点周前/日前/日内三尺度模型定义）
 * 2. training   模型训练（同点位多模型批量预训练 + 滚动修正 + 模型版本库与验证精度对比棒图）
 * 3. launch     算法启动（按域/粒度点选批量启动 + 加权平均发布 + 自动定时调度管理）
 * 4. evaluation 预测评价（多模型横向对比 + 散点/残差/合格率诊断 + 加权平均定权发布 + 一键滚动修正）
 * 5. settings   参数配置（公开 NWP+本地微气象融合 / 新能源未知限电无监督上包络去污 / 负荷极地耦合 / 数据源状态）
 * 6. logs       运行日志（运行状态环形图 + 频次柱图 + 预测运行/训练/滚动修正/弃电事件四维日志审计与导出）
 */
(() => {
  "use strict";

  const C = () => window.ForecastCharts;
  const A = () => window.ForecastAnalysis;
  const Q = () => window.ForecastQuery;
  const D = () => window.ForecastDashboardViews;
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
  const SINGLE_STRATEGIES = STRATEGIES.filter((s) => s.id !== "weighted_ensemble");

  function domainOfPoint(pt) {
    if (!pt) return "renewable";
    if (pt.domain === "weather") return "weather";
    if (pt.domain === "load") return "load";
    return "renewable";
  }

  function specsForPoint(pt) {
    const p = C().palette();
    const dom = domainOfPoint(pt);
    if (dom === "weather") {
      return [
        { key: "wind_speed_mps", label: "风速", unit: "m/s", color: p.c1 },
        { key: "temperature_c", label: "气温", unit: "°C", color: p.c5 },
        { key: "solar_radiation_wm2", label: "辐射", unit: "W/m²", color: p.c2 },
      ];
    }
    if (dom === "load") {
      return [
        { key: "load_kw", label: "预测负荷", unit: "kW", color: p.c2, area: true },
        { key: "net_load_kw", label: "净负荷", unit: "kW", color: p.c1, dashed: true },
      ];
    }
    return [
      { key: "pv_power_kw", label: "光伏", unit: "kW", color: p.c1, area: true },
      { key: "wind_power_kw", label: "风电", unit: "kW", color: p.c3 },
      { key: "renewable_power_kw", label: "新能源合计", unit: "kW", color: p.c2, dashed: true },
    ];
  }

  function enrichRows(rows) {
    return (rows || []).map((r) => {
      const pv = A().finiteValue(r.pv_power_kw);
      const wind = A().finiteValue(r.wind_power_kw);
      const load = A().finiteValue(r.load_kw);
      const ren = pv !== null || wind !== null ? (pv || 0) + (wind || 0) : null;
      return {
        ...r,
        timestamp: r.timestamp || r.timestamp_utc,
        renewable_power_kw: r.renewable_power_kw ?? ren,
        net_load_kw: r.net_load_kw ?? (load !== null && ren !== null ? load - ren : null),
      };
    });
  }

  /* ==================== 1. 预测点定义（含单点三尺度模型定义） ==================== */
  async function renderPointsPage(ctx) {
    const { state, api, navigate } = ctx;
    const domFilter = state.activeDomain || "all";
    const scopeFilter = state.pointScopeFilter || "all";
    const domainPoints = state.pointsForDomain(domFilter);
    const visiblePoints = scopeFilter === "all" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === scopeFilter);
    const activePt = visiblePoints.find((p) => p.id === state.selectedPoint) || visiblePoints[0] || state.points[0];
    if (activePt) state.selectedPoint = activePt.id;

    const settingsRes = await api.get("/api/settings");
    const allSettings = settingsRes.settings || {};
    const ptModelKey = activePt ? `pointModels.${activePt.id}` : "";
    const ptModelCfg = (ptModelKey && allSettings[ptModelKey]) || {
      week_ahead: "weighted_ensemble",
      day_ahead: "weighted_ensemble",
      ultrashort: "hybrid_ridge",
      auto_rolling: true,
    };

    const totalRen = state.points.reduce((s, p) => s + Number(p.pv || 0) + Number(p.wind || 0), 0);
    const totalLoad = state.points.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
    D().renderKpiStrip([
      { label: t("kpi.points"), value: `${state.points.filter((p) => p.enabled).length}/${state.points.length}`, tone: "accent" },
      { label: "气象地点", value: String(state.points.filter((p) => p.domain === "weather").length), tone: "ok" },
      { label: t("scope.grid"), value: String(state.points.filter((p) => p.scope_level === "grid").length) },
      { label: t("scope.group"), value: String(state.points.filter((p) => p.scope_level === "group").length) },
      { label: t("scope.unit"), value: String(state.points.filter((p) => p.scope_level === "unit").length) },
      { label: "新能源装机", value: num(totalRen, 0), unit: "kW", tone: "ok" },
      { label: "负荷额定", value: num(totalLoad, 0), unit: "kW" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="split-main-side">
        <section class="panel">
          <div class="panel-head">
            <h2>独立预测点台账 (${visiblePoints.length})</h2>
            <div class="panel-head-actions">
              <div class="seg-group" id="ptScopeSeg">
                ${["all", "grid", "group", "unit"].map((sc) => `<button type="button" class="seg-btn ${scopeFilter === sc ? "active" : ""}" data-scope="${sc}">${esc(t(`scope.${sc}`))}</button>`).join("")}
              </div>
              <button type="button" class="btn btn-primary" id="addPointBtn">＋ ${esc(t("action.newPoint"))}</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>编号 / 名称</th>
                  <th>业务域</th>
                  <th>粒度</th>
                  <th>气象输入点</th>
                  <th class="num">光/风/荷 (kW)</th>
                  <th class="num">模型</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                ${visiblePoints
                  .map(
                    (pt) => `<tr class="${pt.id === activePt?.id ? "selected" : ""}" data-select-pt="${esc(pt.id)}" style="cursor:pointer">
                      <td><b>${esc(pt.name)}</b> <small style="color:var(--text-secondary)">${esc(pt.id)}</small></td>
                      <td><span class="pill">${esc(t(`domain.${pt.domain || "mixed"}`))}</span></td>
                      <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
                      <td>${pt.weather_point_id ? `<span class="pill ok">${esc(pt.weather_point_id)}</span>` : "—"}</td>
                      <td class="num">${num(pt.pv, 0)}/${num(pt.wind, 0)}/${num(pt.load_capacity_kw, 0)}</td>
                      <td class="num">${pt.active_model_count ?? 0}</td>
                      <td><span class="pill ${pt.enabled ? "ok" : "danger"}">${esc(t(pt.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                      <td>
                        <button type="button" class="btn-link" data-edit-pt="${esc(pt.id)}">${esc(t("action.edit"))}</button>
                        <button type="button" class="btn-link danger" data-del-pt="${esc(pt.id)}">${esc(t("action.delete"))}</button>
                      </td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="8" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>${esc(activePt ? `${activePt.name} · 三尺度模型定义` : "单点模型定义")}</h2>
            <div class="panel-head-actions">
              ${activePt ? `<button type="button" class="btn" id="ptGoTrainBtn">去训练 →</button><button type="button" class="btn btn-primary" id="ptSaveScaleModelsBtn">保存三尺度定义</button>` : ""}
            </div>
          </div>

          <div class="sub-card-box" style="margin-bottom:6px">
            <h3><span>针对该预测点定义周前 / 日前短期 / 日内超短期模型</span><span class="pill ok">${esc(activePt?.id || "")}</span></h3>
            <div class="compact-form-grid" style="margin-top:4px">
              <label class="field"><span>周前预测模型 (7d · 672点)</span>
                <select id="ptWeekModel" class="ctrl">
                  ${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.week_ahead === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>日前短期预测模型 (24h · 96点)</span>
                <select id="ptDayModel" class="ctrl">
                  ${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.day_ahead === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>日内超短期模型 (4h/1h)</span>
                <select id="ptIntraModel" class="ctrl">
                  ${STRATEGIES.map((s) => `<option value="${s.id}" ${ptModelCfg.ultrashort === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
                </select>
              </label>
              <label class="field"><span>误差超限时滚动修正</span>
                <select id="ptAutoRoll" class="ctrl">
                  <option value="1" ${ptModelCfg.auto_rolling !== false ? "selected" : ""}>启用自动滚动修正</option>
                  <option value="0" ${ptModelCfg.auto_rolling === false ? "selected" : ""}>仅手动触发修正</option>
                </select>
              </label>
            </div>
          </div>

          <div class="visual-row-2" style="flex:0 0 124px;margin-bottom:6px">
            <div class="sub-card-box">
              <h3>独立点粒度构成</h3>
              <svg class="chart-svg" id="ptScopeDonut"></svg>
            </div>
            <div class="sub-card-box">
              <h3>独立绑定与五独立状态</h3>
              <div class="kv-list" style="margin-top:2px">
                <div class="kv-item"><span>坐标</span><strong class="num">${num(activePt?.lat, 3)}, ${num(activePt?.lon, 3)}</strong></div>
                <div class="kv-item"><span>气象输入</span><strong>${esc(activePt?.weather_point_id || "NWP+本地")}</strong></div>
                <div class="kv-item"><span>独立运行</span><strong class="num">${activePt?.run_count ?? 0} 次</strong></div>
                <div class="kv-item"><span>最新 MAE</span><strong class="num">${activePt?.latest_mae != null ? num(activePt.latest_mae, 2) : "—"}</strong></div>
              </div>
            </div>
          </div>

          <div class="sub-card-box" style="flex:1 1 auto">
            <h3><span>当前点位最新预测预览 (${esc(t(`horizon.${state.activeHorizon}`))})</span><span class="chart-readout" id="ptPreviewReadout">—</span></h3>
            <svg class="chart-svg" id="ptPreviewChart"></svg>
          </div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderDonut(document.getElementById("ptScopeDonut"), [
      { label: t("scope.grid"), value: state.points.filter((x) => x.scope_level === "grid").length, unit: "点", color: p.c1 },
      { label: t("scope.group"), value: state.points.filter((x) => x.scope_level === "group").length, unit: "点", color: p.c3 },
      { label: t("scope.unit"), value: state.points.filter((x) => x.scope_level === "unit").length, unit: "点", color: p.c2 },
    ], { centerLabel: "点" });

    if (activePt) {
      const kind = activePt.domain === "weather" ? "weather" : "energy";
      const fc = await api.get(`/api/forecast?point_id=${encodeURIComponent(activePt.id)}&horizon=${encodeURIComponent(state.activeHorizon)}&kind=${kind}`);
      const rows = enrichRows(fc.rows || []);
      C().renderLineChart(document.getElementById("ptPreviewChart"), rows, specsForPoint(activePt), {
        width: 520, height: 185, normalize: activePt.domain === "weather", readoutEl: document.getElementById("ptPreviewReadout"),
      });
    }

    stage.querySelectorAll("#ptScopeSeg [data-scope]").forEach((btn) => btn.addEventListener("click", () => { state.pointScopeFilter = btn.dataset.scope; renderPointsPage(ctx); }));
    stage.querySelectorAll("[data-select-pt]").forEach((tr) => tr.addEventListener("click", (e) => { if (e.target.closest("button")) return; state.selectedPoint = tr.dataset.selectPt; renderPointsPage(ctx); }));
    const openEditor = (pt) => ctx.openPointModal(pt, domFilter === "all" ? "renewable" : domFilter, async () => { await ctx.reloadMeta(); await renderPointsPage(ctx); });
    document.getElementById("addPointBtn")?.addEventListener("click", () => openEditor(null));
    stage.querySelectorAll("[data-edit-pt]").forEach((b) => b.addEventListener("click", () => openEditor(state.points.find((x) => x.id === b.dataset.editPt))));
    stage.querySelectorAll("[data-del-pt]").forEach((b) => b.addEventListener("click", () => {
      const pt = state.points.find((x) => x.id === b.dataset.delPt);
      ctx.confirmDanger(t("modal.confirmDeleteTitle"), t("modal.confirmDeletePoint", { id: pt.id, name: pt.name }), async () => {
        await api.post("/api/points/delete", { point_id: pt.id });
        ctx.toast(`已删除预测点 ${pt.id}`, "ok");
        await ctx.reloadMeta();
        await renderPointsPage(ctx);
      });
    }));
    document.getElementById("ptSaveScaleModelsBtn")?.addEventListener("click", async () => {
      await api.post("/api/settings", {
        [ptModelKey]: {
          week_ahead: document.getElementById("ptWeekModel").value,
          day_ahead: document.getElementById("ptDayModel").value,
          ultrashort: document.getElementById("ptIntraModel").value,
          auto_rolling: document.getElementById("ptAutoRoll").value === "1",
        },
      });
      ctx.toast(`已保存 ${activePt.name} 的周前/日前/日内三尺度模型定义`, "ok");
    });
    document.getElementById("ptGoTrainBtn")?.addEventListener("click", () => navigate("/training"));
  }

  /* ==================== 2. 模型训练（同点位多模型批量预训练 + 滚动修正） ==================== */
  async function renderTrainingPage(ctx) {
    const { state, api } = ctx;
    const pt = state.points.find((p) => p.id === state.selectedPoint) || state.points[0];
    const pointId = pt?.id || "P001";
    const horizon = state.activeHorizon || "day_ahead";
    const kind = pt?.domain === "weather" ? "weather" : "energy";

    const [modelsRes, trnRes, updRes] = await Promise.all([
      api.get(`/api/models?point_id=${encodeURIComponent(pointId)}&limit=60`),
      api.get("/api/training-runs?limit=40"),
      api.get("/api/model-updates?limit=30"),
    ]);
    const models = modelsRes.models || [];
    const trns = (trnRes.training_runs || []).filter((x) => !pointId || x.point_id === pointId);
    const updates = updRes.updates || [];

    D().renderKpiStrip([
      { label: "训练对象", value: `${pt?.name || pointId} (${pointId})`, tone: "accent" },
      { label: "预测周期", value: t(`horizon.${horizon}`) },
      { label: "已训模型数", value: String(models.length), tone: "ok" },
      { label: "本点训练次数", value: String(trns.length) },
      { label: "滚动修正次", value: String(updates.length) },
      { label: "数据预处理", value: kind === "weather" ? "公开NWP + 本地微气象融合" : "未知限电上包络去污", tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>同预测点多模型预训练台 <span class="pill accent">${esc(pt?.name || pointId)}</span></h2>
            <div class="panel-head-actions">
              <select id="trnModeSel" class="ctrl">
                <option value="offline">离线全量训练</option>
                <option value="rolling">滚动窗口修正</option>
              </select>
              <select id="trnWinSel" class="ctrl">
                <option value="96">窗口 96点 (1天)</option>
                <option value="288">窗口 288点 (3天)</option>
                <option value="672" selected>窗口 672点 (7天)</option>
              </select>
              <button type="button" class="btn btn-primary" id="startMultiTrainBtn">⚡ 训练所选多模型</button>
            </div>
          </div>
          <div class="preset-chips" id="trnStratList">
            ${SINGLE_STRATEGIES.map((s) => `<label class="chip-btn active"><input type="checkbox" value="${s.id}" checked style="margin-right:4px;vertical-align:middle">${esc(s.name)}</label>`).join("")}
            <span class="pill" style="margin-left:auto">${kind === "weather" ? "输入：公开 NWP(历史+当前+预测) + 本地微气象(历史+当前)" : "输入：绑定气象预测 + 历史出力(未知限电上包络自动去污)"}</span>
          </div>
        </section>

        <div class="split-main-side">
          <section class="panel">
            <div class="panel-head">
              <h2>已训练模型版本库 (${models.length})</h2>
              <span class="pill ok">同点位多模型独立存档</span>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>版本</th><th>模型策略</th><th>周期</th><th class="num">样本</th><th class="num">验证 MAE</th><th>训练时间</th><th>状态</th></tr></thead>
                <tbody>
                  ${models
                    .map((m) => {
                      const mv = Object.values(m.metrics || {}).find((v) => v && typeof v.mae === "number");
                      return `<tr>
                        <td class="num">${esc(m.version)}</td>
                        <td><b>${esc(m.model_name || m.model_type)}</b></td>
                        <td>${esc(t(`horizon.${m.horizon}`))}</td>
                        <td class="num">${mv?.sample_count ?? "—"}</td>
                        <td class="num">${mv?.mae != null ? num(mv.mae, 3) : "—"}</td>
                        <td class="num">${D().fmtTs(m.updated_at)}</td>
                        <td><span class="pill ${m.status === "active" ? "ok" : "danger"}">${esc(m.status)}</span></td>
                      </tr>`;
                    })
                    .join("") || `<tr><td colspan="7" class="empty-cell">点击上方「训练所选多模型」为该预测点构建多模型库</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>多模型验证 MAE 对比 & 滚动修正记录</h2>
              <button type="button" class="btn" id="quickRollBtn">↻ 快速滚动修正</button>
            </div>
            <div class="sub-card-box" style="flex:0 0 165px;margin-bottom:6px">
              <h3>模型库验证集 MAE 横向对比（越低越优）</h3>
              <svg class="chart-svg" id="trnMaeBars"></svg>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>时间</th><th>预测点</th><th>周期</th><th class="num">窗口</th><th>状态</th></tr></thead>
                <tbody>
                  ${updates
                    .slice(0, 14)
                    .map(
                      (u) => `<tr>
                        <td class="num">${D().fmtTs(u.created_at)}</td>
                        <td>${esc(state.pointName(u.point_id))}</td>
                        <td>${esc(t(`horizon.${u.horizon}`))}</td>
                        <td class="num">${u.window_size ?? "—"}</td>
                        <td>${D().statusPill(u.status)}</td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="5" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const barItems = models.slice(0, 6).map((m) => {
      const mv = Object.values(m.metrics || {}).find((v) => v && typeof v.mae === "number");
      return { label: m.model_type || m.version, value: mv?.mae || 0 };
    });
    C().renderCompareBars(document.getElementById("trnMaeBars"), barItems, { width: 440, height: 140, digits: 3 });

    document.getElementById("startMultiTrainBtn").addEventListener("click", async (e) => {
      const strats = [...document.querySelectorAll("#trnStratList input:checked")].map((i) => i.value);
      if (!strats.length) { ctx.toast("请至少选择一种模型", "error"); return; }
      const mode = document.getElementById("trnModeSel").value;
      const win = Number(document.getElementById("trnWinSel").value || 672);
      e.currentTarget.disabled = true;
      try {
        for (const strat of strats) {
          await api.post("/api/train", { point_id: pointId, target_kind: kind, horizon, mode, window_size: win, strategy: strat });
        }
        ctx.toast(`已完成 ${pt?.name || pointId} 的 ${strats.length} 种模型训练`, "ok");
        await ctx.reloadMeta();
        await renderTrainingPage(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });

    document.getElementById("quickRollBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const win = Number(document.getElementById("trnWinSel").value || 672);
        await api.post("/api/model-update", { point_id: pointId, target_kind: kind, horizon, window_size: win, strategy: "hybrid_ridge" });
        ctx.toast("滚动修正完成", "ok");
        await renderTrainingPage(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
  }

  /* ==================== 3. 算法启动（批量启动 + 加权平均发布 + 自动定时调度） ==================== */
  async function renderLaunchPage(ctx) {
    const { state, api, navigate } = ctx;
    const horizon = state.activeHorizon || "day_ahead";
    const enabledPts = state.pointsForDomain(state.activeDomain || "all").filter((p) => p.enabled);
    const [runsRes, schRes] = await Promise.all([
      api.get("/api/runs?limit=50"),
      api.get("/api/schedules"),
    ]);
    const runs = runsRes.runs || [];
    const schedules = schRes.schedules || [];
    const okRate = runs.length ? (runs.filter((r) => r.status === "success").length / runs.length) * 100 : 100;

    D().renderKpiStrip([
      { label: "当前周期", value: t(`horizon.${horizon}`), tone: "accent" },
      { label: "可启动点位", value: String(enabledPts.length) },
      { label: "近期运行", value: String(runs.length) },
      { label: "执行成功率", value: `${num(okRate, 1)}%`, tone: "ok" },
      { label: "自动定时任务", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}` },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>预测算法启动与调度发布台</h2>
            <div class="panel-head-actions">
              <div class="preset-chips">
                <button type="button" class="chip-btn" data-pick="all">全选</button>
                <button type="button" class="chip-btn" data-pick="weather">气象点</button>
                <button type="button" class="chip-btn" data-pick="grid">全网</button>
                <button type="button" class="chip-btn" data-pick="group">组合</button>
                <button type="button" class="chip-btn" data-pick="unit">单机</button>
                <button type="button" class="chip-btn" data-pick="none">清空</button>
              </div>
              <select id="launchModeSel" class="ctrl">
                <option value="ensemble" selected>多模型加权平均集成输出</option>
                <option value="single">单模型快速预测</option>
              </select>
              <select id="launchDelaySel" class="ctrl">
                <option value="now">立即启动</option>
                <option value="15m">预约 +15 分钟</option>
                <option value="60m">预约 +1 小时</option>
              </select>
              <button type="button" class="btn btn-primary" id="launchExecBtn">▶ 启动所选点预测</button>
            </div>
          </div>

          <div class="check-grid" id="launchGrid">
            ${enabledPts
              .map(
                (pt, i) => `<label class="check-tile ${i < 3 ? "is-checked" : ""}" data-dom="${esc(pt.domain)}" data-sc="${esc(pt.scope_level)}">
                  <input type="checkbox" value="${esc(pt.id)}" ${i < 3 ? "checked" : ""}>
                  <span class="tile-text">
                    <b>${esc(pt.name)}</b>
                    <small>${esc(pt.id)} · ${esc(t(`domain.${pt.domain || "mixed"}`))} · ${esc(t(`scope.${pt.scope_level || "grid"}`))}</small>
                  </span>
                </label>`
              )
              .join("")}
          </div>

          <div class="exec-steps" id="launchSteps">
            <div class="exec-step" data-s="1"><span class="step-no">1</span><span>气象预测输入就绪</span></div>
            <div class="exec-step" data-s="2"><span class="step-no">2</span><span>多模型并行推理计算</span></div>
            <div class="exec-step" data-s="3"><span class="step-no">3</span><span>加权平均集成落库</span></div>
            <div class="exec-step" data-s="4"><span class="step-no">4</span><span>调度输入与评价同步</span></div>
          </div>
        </section>

        <div class="split-main-side">
          <section class="panel">
            <div class="panel-head">
              <h2>近期启动记录 (${runs.length})</h2>
              <button type="button" class="btn-link" id="goLogsBtn">全部运行日志 →</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>运行编号</th><th>预测点</th><th>周期</th><th>类型</th><th>时间</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${runs
                    .slice(0, 18)
                    .map(
                      (r) => `<tr>
                        <td class="num">${esc(r.run_id)}</td>
                        <td>${esc(state.pointName(r.point_id))}</td>
                        <td>${esc(t(`horizon.${r.horizon}`))}</td>
                        <td>${esc(r.forecast_kind)}</td>
                        <td class="num">${D().fmtTs(r.started_at)}</td>
                        <td>${D().statusPill(r.status)}</td>
                        <td>
                          <button type="button" class="btn-link" data-watch-pt="${esc(r.point_id)}">实时监视</button>
                          ${r.status === "failed" ? `<button type="button" class="btn-link" data-retry="${esc(r.run_id)}">重试</button>` : ""}
                        </td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>自动定时调度任务</h2>
              <button type="button" class="btn btn-primary" id="addSchBtn">＋ 新增定时</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>任务名</th><th>周期</th><th class="num">频率</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${schedules
                    .map(
                      (s) => `<tr>
                        <td><b>${esc(s.name)}</b></td>
                        <td>${esc(t(`horizon.${s.horizon}`))}</td>
                        <td class="num">${s.cadence_minutes}m</td>
                        <td><span class="pill ${s.enabled ? "ok" : "danger"}">${esc(t(s.enabled ? "status.enabled" : "status.disabled"))}</span></td>
                        <td><button type="button" class="btn-link danger" data-del-sch="${esc(s.schedule_id)}" data-sch-name="${esc(s.name)}">删除</button></td>
                      </tr>`
                    )
                    .join("") || `<tr><td colspan="5" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    const grid = document.getElementById("launchGrid");
    grid.querySelectorAll("input[type=checkbox]").forEach((cb) => cb.addEventListener("change", () => cb.closest(".check-tile").classList.toggle("is-checked", cb.checked)));
    stage.querySelectorAll("[data-pick]").forEach((btn) => btn.addEventListener("click", () => {
      const p = btn.dataset.pick;
      grid.querySelectorAll(".check-tile").forEach((tile) => {
        const cb = tile.querySelector("input");
        cb.checked = p === "all" ? true : p === "none" ? false : p === "weather" ? tile.dataset.dom === "weather" : tile.dataset.sc === p;
        tile.classList.toggle("is-checked", cb.checked);
      });
    }));

    const setStep = (n) => stage.querySelectorAll("#launchSteps .exec-step").forEach((el) => {
      const idx = Number(el.dataset.s);
      el.classList.toggle("done", idx < n);
      el.classList.toggle("active", idx === n);
    });

    document.getElementById("launchExecBtn").addEventListener("click", async (e) => {
      const checked = [...grid.querySelectorAll("input:checked")].map((i) => i.value);
      if (!checked.length) { ctx.toast("请至少选择一个预测点", "error"); return; }
      const mode = document.getElementById("launchModeSel").value;
      const delay = document.getElementById("launchDelaySel").value;
      const scheduledAt = delay === "now" ? null : new Date(Date.now() + (delay === "15m" ? 15 : 60) * 60000).toISOString();
      e.currentTarget.disabled = true;
      setStep(1);
      try {
        setStep(2);
        if (mode === "ensemble" && !scheduledAt) {
          for (const pid of checked) {
            const pt = state.points.find((x) => x.id === pid);
            await api.post("/api/ensemble/compare", { point_id: pid, horizon, domain: domainOfPoint(pt), publish_ensemble: true });
          }
          setStep(4);
          ctx.toast(`已完成 ${checked.length} 个独立点的多模型加权平均预测发布`, "ok");
        } else {
          await api.post("/api/run", { point_ids: checked, horizon, kind: "combined", trigger: scheduledAt ? "scheduled" : "manual", scheduled_at: scheduledAt });
          setStep(4);
          ctx.toast(scheduledAt ? "已加入预约调度队列" : `已完成 ${checked.length} 个点位预测`, "ok");
        }
        setTimeout(() => renderLaunchPage(ctx), 300);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });

    document.getElementById("goLogsBtn").addEventListener("click", () => navigate("/logs"));
    stage.querySelectorAll("[data-watch-pt]").forEach((b) => b.addEventListener("click", () => { state.selectedPoint = b.dataset.watchPt; navigate("/realtime-monitor"); }));
    stage.querySelectorAll("[data-retry]").forEach((b) => b.addEventListener("click", async () => {
      await api.post("/api/run/retry", { run_id: b.dataset.retry });
      ctx.toast("重试执行完成", "ok");
      await renderLaunchPage(ctx);
    }));
    document.getElementById("addSchBtn").addEventListener("click", () => ctx.openScheduleModal(horizon, "combined", enabledPts, () => renderLaunchPage(ctx)));
    stage.querySelectorAll("[data-del-sch]").forEach((b) => b.addEventListener("click", () => {
      ctx.confirmDanger(t("modal.confirmDeleteTitle"), t("modal.confirmDeleteSchedule", { name: b.dataset.schName }), async () => {
        await api.post("/api/schedules/delete", { schedule_id: b.dataset.delSch });
        ctx.toast("已删除定时任务", "ok");
        await renderLaunchPage(ctx);
      });
    }));
  }

  /* ==================== 4. 预测评价（多模型对比 + 散点残差 + 加权平均定权 + 滚动修正） ==================== */
  async function renderEvaluationPage(ctx) {
    const { state, api } = ctx;
    const pt = state.points.find((p) => p.id === state.selectedPoint) || state.points[0];
    const pointId = pt?.id || "P001";
    const domain = domainOfPoint(pt);
    const horizon = state.activeHorizon || "day_ahead";

    const [cmp, evalRes] = await Promise.all([
      api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain }),
      api.get(`/api/evaluations?point_id=${encodeURIComponent(pointId)}&limit=40`),
    ]);

    let ensembleData = cmp;
    const evaluations = evalRes.evaluations || [];
    const em = ensembleData.ensemble?.metrics || {};
    const primaryTarget = ensembleData.primary_target || specsForPoint(pt)[0].key;

    D().renderKpiStrip([
      { label: "评价点位", value: `${pt?.name || pointId}`, tone: "accent" },
      { label: "加权集成 MAE", value: num(em.mae, 3), tone: "ok" },
      { label: "加权集成 RMSE", value: num(em.rmse, 3) },
      { label: "偏差 BIAS", value: num(em.bias, 3) },
      { label: "nMAE", value: em.nmae != null ? `${num(em.nmae, 2)}%` : "—" },
      { label: "决定系数 R²", value: em.r2 != null ? num(em.r2, 3) : "—", tone: "ok" },
      { label: "调度合格率", value: em.pass_rate != null ? `${num(em.pass_rate, 1)}%` : "—", tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="dash-grid-sub">
        <section class="panel">
          <div class="panel-head">
            <h2>多模型结果对比 & 加权平均输出 <span class="pill accent">${esc(t(`horizon.${horizon}`))}</span></h2>
            <div class="panel-head-actions">
              <div class="seg-group" id="evalModeSeg">
                <button type="button" class="seg-btn active" data-em="curves">多模型曲线</button>
                <button type="button" class="seg-btn" data-em="rmse">RMSE 棒图</button>
                <button type="button" class="seg-btn" data-em="mae">MAE 棒图</button>
              </div>
              <button type="button" class="btn btn-primary" id="evalPublishBtn">★ 发布加权平均输出</button>
            </div>
          </div>
          <div class="chart-wrap">
            <div class="chart-legend">
              <div class="chart-legend-items" id="evalLegend"></div>
              <span class="chart-readout" id="evalReadout">—</span>
            </div>
            <svg class="chart-svg" id="evalMainSvg"></svg>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>合格率仪表 & 误差诊断</h2>
            <div class="seg-group" id="evalDiagSeg">
              <button type="button" class="seg-btn active" data-dg="scatter">预测-实测散点</button>
              <button type="button" class="seg-btn" data-dg="residual">残差柱状图</button>
            </div>
          </div>
          <div class="visual-row-2" style="flex:1 1 auto">
            <div class="sub-card-box" style="flex:0.75 1 0">
              <h3><span>集成合格率</span><span class="num">R² ${num(em.r2, 3)}</span></h3>
              <svg class="chart-svg" id="evalGaugeSvg"></svg>
            </div>
            <div class="sub-card-box" style="flex:1.25 1 0">
              <h3 id="evalDiagTitle">预测 vs 实测相关性 (y=x)</h3>
              <svg class="chart-svg" id="evalDiagSvg"></svg>
            </div>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>多模型误差矩阵与权重分配</h2>
            <div class="panel-head-actions">
              <button type="button" class="btn" id="evalAutoWBtn">按误差自动定权</button>
              <button type="button" class="btn btn-primary" id="evalApplyWBtn">应用并重算</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>模型策略</th><th class="num">MAE</th><th class="num">RMSE</th><th class="num">BIAS</th><th class="num">R²</th><th class="num">合格率%</th><th class="num">权重</th></tr></thead>
              <tbody id="evalModelsTbody"></tbody>
            </table>
          </div>
        </section>

        <section class="panel">
          <div class="panel-head">
            <h2>历史运行独立评价 & 一键滚动修正</h2>
            <div class="panel-head-actions">
              <select id="evalRollWin" class="ctrl">
                <option value="96">96点 (1天)</option>
                <option value="288">288点 (3天)</option>
                <option value="672" selected>672点 (7天)</option>
              </select>
              <button type="button" class="btn btn-primary" id="evalRollBtn">↻ 滚动修正</button>
              <button type="button" class="btn" id="evalPendingBtn">刷新待评</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>运行编号</th><th>周期</th><th class="num">样本</th><th class="num">MAE</th><th class="num">RMSE</th><th>状态</th><th>操作</th></tr></thead>
              <tbody>
                ${evaluations
                  .map(
                    (e) => `<tr>
                      <td class="num">${esc(e.run_id)}</td>
                      <td>${esc(t(`horizon.${e.horizon}`))}</td>
                      <td class="num">${e.sample_count ?? 0}</td>
                      <td class="num">${e.mae != null ? num(e.mae, 3) : "—"}</td>
                      <td class="num">${e.rmse != null ? num(e.rmse, 3) : "—"}</td>
                      <td>${D().statusPill(e.status)}</td>
                      <td><button type="button" class="btn-link" data-reval="${esc(e.run_id)}">重评</button></td>
                    </tr>`
                  )
                  .join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    `;

    let chartMode = "curves";
    let diagMode = "scatter";

    function draw() {
      const p = C().palette();
      const models = ensembleData.models || [];
      const ens = ensembleData.ensemble || {};
      const mColors = [p.c1, p.c5, p.c2, p.c6];

      document.getElementById("evalModelsTbody").innerHTML =
        models
          .map(
            (m) => `<tr>
              <td><b>${esc(m.name)}</b></td>
              <td class="num">${num(m.metrics?.mae, 3)}</td>
              <td class="num">${num(m.metrics?.rmse, 3)}</td>
              <td class="num">${num(m.metrics?.bias, 3)}</td>
              <td class="num">${num(m.metrics?.r2, 3)}</td>
              <td class="num">${num(m.metrics?.pass_rate, 1)}%</td>
              <td class="cell-inline-host"><input type="number" step="0.05" min="0" max="1" class="cell-inline-control num" data-ws="${esc(m.strategy)}" value="${Number(m.weight || 0).toFixed(2)}"></td>
            </tr>`
          )
          .join("") +
        `<tr class="selected">
          <td><b>★ ${esc(ens.name || "多模型加权平均集成")}</b></td>
          <td class="num"><b>${num(ens.metrics?.mae, 3)}</b></td>
          <td class="num"><b>${num(ens.metrics?.rmse, 3)}</b></td>
          <td class="num">${num(ens.metrics?.bias, 3)}</td>
          <td class="num"><b>${num(ens.metrics?.r2, 3)}</b></td>
          <td class="num"><b>${num(ens.metrics?.pass_rate, 1)}%</b></td>
          <td class="num"><b>1.00</b></td>
        </tr>`;

      const svg = document.getElementById("evalMainSvg");
      const leg = document.getElementById("evalLegend");
      const rdo = document.getElementById("evalReadout");
      if (chartMode === "curves") {
        const ensSeries = ens.series || [];
        const merged = ensSeries.map((row, i) => {
          const item = { timestamp: row.timestamp, ensemble: row[primaryTarget] };
          models.forEach((m) => { item[m.strategy] = m.series?.[i]?.[primaryTarget]; });
          return item;
        });
        const unit = A().metricUnits[primaryTarget] || "";
        const specs = [
          ...models.map((m, i) => ({ key: m.strategy, label: m.name, unit, color: mColors[i % mColors.length], dashed: true, width: 1.5 })),
          { key: "ensemble", label: "★ 加权平均输出", unit, color: p.ok, width: 2.8, area: true },
        ];
        leg.innerHTML = specs.map((s) => `<span class="chart-legend-item"><i class="legend-swatch ${s.dashed ? "dashed" : ""}" style="${s.dashed ? `color:${s.color}` : `background:${s.color}`}"></i>${esc(s.label)}</span>`).join("");
        C().renderLineChart(svg, merged, specs, { width: 900, height: 255, readoutEl: rdo });
      } else {
        leg.innerHTML = `<span class="chart-legend-item">${chartMode.toUpperCase()} 对比（越低越优）</span>`;
        rdo.textContent = `加权集成 ${chartMode.toUpperCase()} = ${num(ens.metrics?.[chartMode], 3)}`;
        C().renderCompareBars(svg, [
          ...models.map((m) => ({ label: m.name, value: m.metrics?.[chartMode] || 0 })),
          { label: "★ 加权平均集成", value: ens.metrics?.[chartMode] || 0, highlight: true },
        ], { width: 640, height: 220, digits: 3 });
      }

      C().renderGauge(document.getElementById("evalGaugeSvg"), ens.metrics?.pass_rate ?? 0, { unit: "%", label: "集成合格率", color: p.ok });
      const scatter = ensembleData.validation_scatter || [];
      if (diagMode === "scatter") {
        document.getElementById("evalDiagTitle").textContent = "预测 vs 实测相关性 (y=x)";
        C().renderScatterChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      } else {
        document.getElementById("evalDiagTitle").textContent = "正负残差分布 (预测 - 实测)";
        C().renderResidualBarChart(document.getElementById("evalDiagSvg"), scatter, { width: 360, height: 195 });
      }
    }

    draw();

    const readWeights = () => {
      const w = {};
      stage.querySelectorAll("[data-ws]").forEach((inp) => { w[inp.dataset.ws] = Math.max(0, Number(inp.value || 0)); });
      return w;
    };

    stage.querySelectorAll("#evalModeSeg [data-em]").forEach((b) => b.addEventListener("click", () => {
      chartMode = b.dataset.em;
      stage.querySelectorAll("#evalModeSeg [data-em]").forEach((x) => x.classList.toggle("active", x === b));
      draw();
    }));
    stage.querySelectorAll("#evalDiagSeg [data-dg]").forEach((b) => b.addEventListener("click", () => {
      diagMode = b.dataset.dg;
      stage.querySelectorAll("#evalDiagSeg [data-dg]").forEach((x) => x.classList.toggle("active", x === b));
      draw();
    }));
    document.getElementById("evalAutoWBtn").addEventListener("click", async () => {
      ensembleData = await api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain, save_weights: true });
      draw();
      ctx.toast("已按验证集 1/RMSE 自动定权", "ok");
    });
    document.getElementById("evalApplyWBtn").addEventListener("click", async () => {
      ensembleData = await api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain, weights: readWeights(), save_weights: true });
      draw();
      ctx.toast("自定义加权权重已生效", "ok");
    });
    document.getElementById("evalPublishBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const res = await api.post("/api/ensemble/compare", { point_id: pointId, horizon, domain, weights: readWeights(), save_weights: true, publish_ensemble: true });
        ensembleData = res;
        draw();
        ctx.toast(`已发布加权平均输出 (${res.published_run_id})`, "ok");
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("evalRollBtn").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const win = Number(document.getElementById("evalRollWin").value || 672);
        await api.post("/api/model-update", { point_id: pointId, target_kind: domain === "weather" ? "weather" : "energy", horizon, window_size: win, strategy: "hybrid_ridge" });
        ctx.toast(`滚动修正已完成 (窗口 ${win} 点)`, "ok");
        await renderEvaluationPage(ctx);
      } catch (err) { ctx.toast(err.message, "error"); }
      finally { e.currentTarget.disabled = false; }
    });
    document.getElementById("evalPendingBtn").addEventListener("click", async () => {
      const res = await api.post("/api/evaluate-pending", { limit: 200 });
      ctx.toast(`已刷新：完成 ${res.completed} 条，待实测 ${res.pending} 条`, "ok");
      await renderEvaluationPage(ctx);
    });
    stage.querySelectorAll("[data-reval]").forEach((b) => b.addEventListener("click", async () => {
      await api.post("/api/evaluate", { run_id: b.dataset.reval });
      ctx.toast(`已重新评价 ${b.dataset.reval}`, "ok");
      await renderEvaluationPage(ctx);
    }));
  }

  /* ==================== 5. 参数配置（统一算法策略 / NWP 融合 / 未知限电去污 / 库表监测） ==================== */
  async function renderSettingsPage(ctx) {
    const { api } = ctx;
    const [stRes, nwpRes, healthRes, obsRes] = await Promise.all([
      api.get("/api/settings"),
      api.get("/api/nwp-sources"),
      api.get("/api/health"),
      api.get("/api/observation-summary"),
    ]);
    const st = stRes.settings || {};
    const nwps = nwpRes.sources || [];
    const tables = healthRes.tables || {};
    const stations = obsRes.stations || [];

    D().renderKpiStrip([
      { label: "SQLite Schema", value: `v${healthRes.schema_version ?? 7}`, tone: "accent" },
      { label: "NWP 数据源", value: `${nwps.filter((n) => n.enabled).length}/${nwps.length}`, tone: "ok" },
      { label: "气象融合窗口", value: String(st.biasWindow || 96), unit: "点" },
      { label: "未知限电去污", value: st.curtailmentCleaningPolicy === "none" ? "关闭" : `P${Math.round(Number(st.curtailmentEnvelopeQuantile || 0.85) * 100)} 上包络`, tone: "ok" },
      { label: "本地观测源", value: String(stations.length) },
      { label: "能源预测条数", value: String(tables.energy_forecasts ?? 0) },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>南极考察站全局预测策略配置（全选择题）</h2>
            <button type="button" class="btn btn-primary" id="saveAllSettingsBtn">${esc(t("action.save"))}</button>
          </div>
          <div class="compact-form-grid">
            <label class="field"><span>主公开 NWP 源</span>
              <select id="sNwpPrimary" class="ctrl">${nwps.map((n) => `<option value="${esc(n.source_id)}">${esc(n.name)}</option>`).join("")}</select>
            </label>
            <label class="field"><span>NWP 刷新周期</span>
              <select id="sNwpRefresh" class="ctrl">
                ${[15, 30, 60, 180].map((v) => `<option value="${v}" ${(nwps[0]?.refresh_minutes || 15) == v ? "selected" : ""}>每 ${v} 分钟</option>`).join("")}
              </select>
            </label>
            <label class="field"><span>NWP + 本地微气象融合窗口</span>
              <select id="sBiasWin" class="ctrl">
                ${[48, 96, 192, 672].map((v) => `<option value="${v}" ${(st.biasWindow || 96) == v ? "selected" : ""}>${v} 点 (${v / 4}h)</option>`).join("")}
              </select>
            </label>
            <label class="field"><span>未知限电历史数据去污</span>
              <select id="sCurtailPol" class="ctrl">
                <option value="upper_envelope_filter" ${(st.curtailmentCleaningPolicy || "upper_envelope_filter") === "upper_envelope_filter" ? "selected" : ""}>无监督物理上包络过滤</option>
                <option value="none" ${st.curtailmentCleaningPolicy === "none" ? "selected" : ""}>关闭去污</option>
              </select>
            </label>
            <label class="field"><span>上包络分位阈值</span>
              <select id="sCurtailQ" class="ctrl">
                ${[0.75, 0.80, 0.85, 0.90].map((v) => `<option value="${v}" ${Number(st.curtailmentEnvelopeQuantile || 0.85) === v ? "selected" : ""}>P${Math.round(v * 100)}</option>`).join("")}
              </select>
            </label>
            <label class="field"><span>疑似限电剔除比例</span>
              <select id="sCurtailR" class="ctrl">
                ${[0.35, 0.45, 0.55, 0.65].map((v) => `<option value="${v}" ${Number(st.curtailmentDropRatio || 0.45) === v ? "selected" : ""}>&lt; ${Math.round(v * 100)}% 包络</option>`).join("")}
              </select>
            </label>
            <label class="field"><span>默认调度输出策略</span>
              <select id="sDefStrat" class="ctrl">
                ${STRATEGIES.map((s) => `<option value="${s.id}" ${(st.energyModel || "weighted_ensemble") === s.id ? "selected" : ""}>${esc(s.name)}</option>`).join("")}
              </select>
            </label>
            <label class="field"><span>极地负荷温度耦合</span>
              <select id="sTempCoup" class="ctrl">
                <option value="polar_heating" ${(st.tempCoupling || "polar_heating") === "polar_heating" ? "selected" : ""}>极地低温采暖增强</option>
                <option value="standard" ${st.tempCoupling === "standard" ? "selected" : ""}>标准气象耦合</option>
              </select>
            </label>
          </div>
        </section>

        <div class="split-main-side">
          <section class="panel">
            <div class="panel-head">
              <h2>多气象信源配置（历史值 + 预测值 · 加权融合）</h2>
              <button type="button" class="btn btn-primary" id="saveNwpMatrixBtn">保存信源权重与开关</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead>
                  <tr>
                    <th>气象信源</th>
                    <th>平台</th>
                    <th style="width:92px" class="num">刷新(m)</th>
                    <th style="width:82px" class="num">融合权重</th>
                    <th style="width:92px">状态</th>
                  </tr>
                </thead>
                <tbody id="nwpMatrixBody">
                  ${nwps
                    .map((n) => {
                      const defW = { "openmeteo-icon": 0.35, "visual-crossing": 0.20, "solcast-solar": 0.25, "meteoblue-nems": 0.20, "noaa-gfs": 0.15 }[n.source_id] ?? 0.20;
                      const wVal = (st.nwpWeights && st.nwpWeights[n.source_id] != null) ? st.nwpWeights[n.source_id] : defW;
                      return `<tr>
                        <td><b>${esc(n.name)}</b></td>
                        <td>${esc(n.provider)}</td>
                        <td class="cell-inline-host">
                          <select class="cell-inline-control num" data-nwp-ref="${esc(n.source_id)}">
                            ${[15, 30, 60, 180].map((v) => `<option value="${v}" ${Number(n.refresh_minutes) === v ? "selected" : ""}>${v}m</option>`).join("")}
                          </select>
                        </td>
                        <td class="cell-inline-host">
                          <input type="number" step="0.05" min="0" max="1" class="cell-inline-control num" data-nwp-w="${esc(n.source_id)}" value="${Number(wVal).toFixed(2)}">
                        </td>
                        <td class="cell-inline-host">
                          <select class="cell-inline-control" data-nwp-en="${esc(n.source_id)}">
                            <option value="1" ${n.enabled ? "selected" : ""}>启用</option>
                            <option value="0" ${!n.enabled ? "selected" : ""}>停用</option>
                          </select>
                        </td>
                      </tr>`;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head">
              <h2>数据仓规模 & 本地微气象接入</h2>
              <div class="seg-group" id="settingsRightSeg">
                <button type="button" class="seg-btn active" data-sr="db">SQLite 库表</button>
                <button type="button" class="seg-btn" data-sr="aws">本地微气象 (${stations.length})</button>
              </div>
            </div>
            <div id="settingsDbPane" style="display:flex;flex:1 1 auto;min-height:0">
              <svg class="chart-svg" id="settingsDbBars"></svg>
            </div>
            <div id="settingsAwsPane" class="table-wrap" hidden>
              <table class="data-table">
                <thead><tr><th>测站 / 来源</th><th class="num">样本数</th><th class="num">质量%</th><th>状态</th></tr></thead>
                <tbody>
                  ${stations.length
                    ? stations.map((s) => `<tr>
                        <td><b>${esc(s.name)}</b></td>
                        <td class="num">${s.sample_count ?? 0}</td>
                        <td class="num">${num(s.quality, 1)}%</td>
                        <td><span class="pill ok">${esc(s.status || "在线")}</span></td>
                      </tr>`).join("")
                    : `<tr><td colspan="4" class="empty-cell">暂无本地微气象入库（通过 POST /api/weather-observations 写入后自动融合与跨点继承）</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    C().renderCompareBars(
      document.getElementById("settingsDbBars"),
      [
        { label: "能源预测表", value: tables.energy_forecasts || 0, highlight: true },
        { label: "气象预测表", value: tables.weather_forecasts || 0 },
        { label: "NWP 缓存表", value: tables.nwp_forecasts || 0 },
        { label: "运行记录表", value: tables.forecast_runs || 0 },
        { label: "独立预测点", value: tables.forecast_points || 0 },
        { label: "模型注册表", value: tables.model_registry || 0 },
      ],
      { width: 460, height: 230, digits: 0, unit: "行" }
    );

    document.querySelectorAll("#settingsRightSeg [data-sr]").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#settingsRightSeg [data-sr]").forEach((b) => b.classList.toggle("active", b === btn));
        const showAws = btn.dataset.sr === "aws";
        document.getElementById("settingsDbPane").hidden = showAws;
        document.getElementById("settingsAwsPane").hidden = !showAws;
      });
    });

    document.getElementById("saveNwpMatrixBtn")?.addEventListener("click", async () => {
      const nwpWeights = {};
      for (const n of nwps) {
        const refEl = document.querySelector(`[data-nwp-ref="${n.source_id}"]`);
        const wEl = document.querySelector(`[data-nwp-w="${n.source_id}"]`);
        const enEl = document.querySelector(`[data-nwp-en="${n.source_id}"]`);
        nwpWeights[n.source_id] = Math.max(0, Number(wEl?.value || 0.2));
        await api.post("/api/nwp-sources", {
          ...n,
          refresh_minutes: Number(refEl?.value || n.refresh_minutes || 60),
          enabled: enEl?.value === "1",
        });
      }
      await api.post("/api/settings", { nwpWeights });
      ctx.toast("已保存 4 大多气象信源开关、刷新频率与加权融合权重", "ok");
      await renderSettingsPage(ctx);
    });

    document.getElementById("saveAllSettingsBtn").addEventListener("click", async () => {
      const primaryId = document.getElementById("sNwpPrimary").value;
      const primary = nwps.find((n) => n.source_id === primaryId);
      if (primary) {
        await api.post("/api/nwp-sources", { ...primary, refresh_minutes: Number(document.getElementById("sNwpRefresh").value) });
      }
      await api.post("/api/settings", {
        biasWindow: Number(document.getElementById("sBiasWin").value),
        curtailmentCleaningPolicy: document.getElementById("sCurtailPol").value,
        curtailmentEnvelopeQuantile: Number(document.getElementById("sCurtailQ").value),
        curtailmentDropRatio: Number(document.getElementById("sCurtailR").value),
        energyModel: document.getElementById("sDefStrat").value,
        tempCoupling: document.getElementById("sTempCoup").value,
      });
      ctx.toast("全局参数配置已保存", "ok");
      await renderSettingsPage(ctx);
    });
  }

  /* ==================== 6. 运行日志（审计大屏：状态环图 + 频次柱图 + 四类日志分页表） ==================== */
  async function renderLogsPage(ctx) {
    const { state, api, navigate } = ctx;
    const [runsRes, trnRes, updRes, curRes] = await Promise.all([
      api.get("/api/runs?limit=150"),
      api.get("/api/training-runs?limit=100"),
      api.get("/api/model-updates?limit=100"),
      api.get("/api/curtailment-events?limit=100"),
    ]);
    const runs = runsRes.runs || [];
    const trns = trnRes.training_runs || [];
    const upds = updRes.updates || [];
    const curts = curRes.events || [];
    const okCnt = runs.filter((r) => r.status === "success").length;
    const failCnt = runs.filter((r) => r.status === "failed").length;

    D().renderKpiStrip([
      { label: "预测运行日志", value: String(runs.length), tone: "accent" },
      { label: "成功", value: String(okCnt), tone: "ok" },
      { label: "失败", value: String(failCnt), tone: failCnt > 0 ? "danger" : "" },
      { label: "模型训练日志", value: String(trns.length) },
      { label: "滚动修正日志", value: String(upds.length) },
      { label: "弃电事件记录", value: String(curts.length) },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <div class="visual-row-2" style="flex:0 0 170px">
          <section class="panel">
            <div class="panel-head"><h2>运行状态分布</h2><span class="pill ok">成功率 ${runs.length ? num((okCnt / runs.length) * 100, 1) : "100.0"}%</span></div>
            <svg class="chart-svg" id="logStatusDonut"></svg>
          </section>
          <section class="panel">
            <div class="panel-head"><h2>按预测周期执行频次统计</h2><span class="pill accent">周前 / 日前 / 日内</span></div>
            <svg class="chart-svg" id="logHorizonCols"></svg>
          </section>
        </div>

        <section class="panel" style="flex:1 1 auto">
          <div class="panel-head">
            <div class="seg-group" id="logTabSeg">
              <button type="button" class="seg-btn active" data-ltab="runs">预测运行 (${runs.length})</button>
              <button type="button" class="seg-btn" data-ltab="train">模型训练 (${trns.length})</button>
              <button type="button" class="seg-btn" data-ltab="updates">滚动修正 (${upds.length})</button>
              <button type="button" class="seg-btn" data-ltab="curtail">弃电事件 (${curts.length})</button>
            </div>
            <div class="panel-head-actions">
              <select id="logStatusSel" class="ctrl">
                <option value="all">全部状态</option>
                <option value="success">仅成功</option>
                <option value="failed">仅失败</option>
              </select>
              <button type="button" class="btn btn-primary" id="logExportBtn">${esc(t("action.exportCsv"))}</button>
            </div>
          </div>
          <div class="table-wrap" id="logTableWrap">
            <table class="data-table"><thead id="logThead"></thead><tbody id="logTbody"></tbody></table>
          </div>
          <div id="logPagerHost"></div>
        </section>
      </div>
    `;

    const p = C().palette();
    C().renderDonut(document.getElementById("logStatusDonut"), [
      { label: "成功", value: okCnt, unit: "次", color: p.ok },
      { label: "失败", value: failCnt, unit: "次", color: p.danger },
      { label: "其他", value: Math.max(0, runs.length - okCnt - failCnt), unit: "次", color: p.warn },
    ], { centerLabel: "运行" });

    C().renderColumnChart(
      document.getElementById("logHorizonCols"),
      ["周前(7d)", "日前(24h)", "日内4h", "日内1h"],
      [{
        label: "执行次数",
        color: p.c1,
        values: ["week_ahead", "day_ahead", "ultrashort", "hour_ahead"].map((h) => runs.filter((r) => r.horizon === h).length),
      }],
      { width: 480, height: 120, unit: "次" }
    );

    let activeTab = "runs";
    const pager = Q().installPager(document.getElementById("logTableWrap"), document.getElementById("logTbody"), document.getElementById("logPagerHost"));

    function drawTable() {
      const stFilter = document.getElementById("logStatusSel").value;
      const thead = document.getElementById("logThead");
      const tbody = document.getElementById("logTbody");
      if (activeTab === "runs") {
        const list = runs.filter((r) => stFilter === "all" || r.status === stFilter);
        thead.innerHTML = `<tr><th>运行编号</th><th>预测点</th><th>周期</th><th>类型</th><th>触发</th><th>开始时间</th><th class="num">写入</th><th>状态</th><th>操作</th></tr>`;
        tbody.innerHTML = list.map((r) => `<tr>
          <td class="num">${esc(r.run_id)}</td>
          <td>${esc(state.pointName(r.point_id))}</td>
          <td>${esc(t(`horizon.${r.horizon}`))}</td>
          <td>${esc(r.forecast_kind)}</td>
          <td>${esc(r.trigger_type)}</td>
          <td class="num">${D().fmtTs(r.started_at)}</td>
          <td class="num">${r.rows_written ?? 0}</td>
          <td>${D().statusPill(r.status)}</td>
          <td>
            <button type="button" class="btn-link" data-log-watch="${esc(r.point_id)}">监视</button>
            ${r.status === "failed" ? `<button type="button" class="btn-link" data-log-retry="${esc(r.run_id)}">重试</button>` : ""}
          </td>
        </tr>`).join("") || `<tr><td colspan="9" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "train") {
        const list = trns.filter((r) => stFilter === "all" || r.status === stFilter);
        thead.innerHTML = `<tr><th>训练编号</th><th>预测点</th><th>周期</th><th>模式</th><th class="num">样本数</th><th>开始时间</th><th>状态</th></tr>`;
        tbody.innerHTML = list.map((r) => `<tr>
          <td class="num">${esc(r.training_id)}</td>
          <td>${esc(state.pointName(r.point_id))}</td>
          <td>${esc(t(`horizon.${r.horizon}`))}</td>
          <td>${esc(r.training_mode)}</td>
          <td class="num">${r.sample_count ?? 0}</td>
          <td class="num">${D().fmtTs(r.started_at)}</td>
          <td>${D().statusPill(r.status)}</td>
        </tr>`).join("") || `<tr><td colspan="7" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else if (activeTab === "updates") {
        thead.innerHTML = `<tr><th>更新编号</th><th>模型编号</th><th>预测点</th><th>周期</th><th class="num">窗口</th><th class="num">样本</th><th>时间</th><th>状态</th></tr>`;
        tbody.innerHTML = upds.map((u) => `<tr>
          <td class="num">${esc(u.update_id)}</td>
          <td class="num">${esc(u.model_id)}</td>
          <td>${esc(state.pointName(u.point_id))}</td>
          <td>${esc(t(`horizon.${u.horizon}`))}</td>
          <td class="num">${u.window_size ?? "—"}</td>
          <td class="num">${u.sample_count ?? 0}</td>
          <td class="num">${D().fmtTs(u.created_at)}</td>
          <td>${D().statusPill(u.status)}</td>
        </tr>`).join("") || `<tr><td colspan="8" class="empty-cell">${esc(t("empty.noData"))}</td></tr>`;
      } else {
        thead.innerHTML = `<tr><th>事件编号</th><th>预测点</th><th>起止时间</th><th class="num">弃电功率(kW)</th><th>原因</th><th>来源</th></tr>`;
        tbody.innerHTML = curts.map((c) => `<tr>
          <td class="num">${esc(c.event_id)}</td>
          <td>${esc(state.pointName(c.point_id))}</td>
          <td class="num">${D().fmtTs(c.start_time_utc)} — ${D().fmtTs(c.end_time_utc)}</td>
          <td class="num">${num(c.curtailed_power_kw, 1)}</td>
          <td>${esc(c.reason || "—")}</td>
          <td>${esc(c.source)}</td>
        </tr>`).join("") || `<tr><td colspan="6" class="empty-cell">暂无已确认弃电事件（未确认差值默认标注未知）</td></tr>`;
      }
      tbody.querySelectorAll("[data-log-watch]").forEach((b) => b.addEventListener("click", () => { state.selectedPoint = b.dataset.logWatch; navigate("/realtime-monitor"); }));
      tbody.querySelectorAll("[data-log-retry]").forEach((b) => b.addEventListener("click", async () => { await api.post("/api/run/retry", { run_id: b.dataset.logRetry }); ctx.toast("重试完成", "ok"); await renderLogsPage(ctx); }));
      pager.refresh();
    }

    drawTable();
    stage.querySelectorAll("#logTabSeg [data-ltab]").forEach((b) => b.addEventListener("click", () => {
      activeTab = b.dataset.ltab;
      stage.querySelectorAll("#logTabSeg [data-ltab]").forEach((x) => x.classList.toggle("active", x === b));
      drawTable();
    }));
    document.getElementById("logStatusSel").addEventListener("change", drawTable);
    document.getElementById("logExportBtn").addEventListener("click", () => {
      const map = { runs, train: trns, updates: upds, curtail: curts };
      const list = map[activeTab] || [];
      if (!list.length) { ctx.toast("当前无可导出记录", "error"); return; }
      Q().downloadCSV(list, Object.keys(list[0]), `forecast-log-${activeTab}`);
    });
  }

  window.ForecastPageViews = {
    points: renderPointsPage,
    training: renderTrainingPage,
    launch: renderLaunchPage,
    evaluation: renderEvaluationPage,
    settings: renderSettingsPage,
    logs: renderLogsPage,
  };
})();
