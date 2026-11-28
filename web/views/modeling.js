/* 预测点定义 (/points)、模型训练 (/training)、算法启动 (/launch) 三大独立解耦模块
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
  ];

  const TARGETS_BY_DOMAIN = {
    weather: ["wind_speed_mps", "temperature_c", "solar_radiation_wm2"],
    renewable: ["pv_power_kw", "wind_power_kw"],
    load: ["load_kw"],
  };

  /* ==================== 1. 预测点定义 (/points) ==================== */
  async function renderDomainPoints(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const domainPoints = state.pointsForDomain(domain);
    const scopeFilter = domain === "weather" ? "all" : (state.pointScopeFilter || "all");
    const visiblePoints = scopeFilter === "all" ? domainPoints : domainPoints.filter((p) => (p.scope_level || "grid") === scopeFilter);

    const kpis = [
      { label: "当前业务域", value: domainMeta.label, tone: "accent" },
      { label: `${domainMeta.shortLabel}点位总数`, value: `${domainPoints.filter((p) => p.enabled).length}/${domainPoints.length}`, tone: "ok" },
    ];
    if (domain === "renewable") {
      const totalPv = domainPoints.reduce((s, p) => s + Number(p.pv || 0), 0);
      const totalWind = domainPoints.reduce((s, p) => s + Number(p.wind || 0), 0);
      kpis.push({ label: "风电总装机", value: num(totalWind, 0), unit: "kW", tone: "ok" });
      kpis.push({ label: "光伏总装机", value: num(totalPv, 0), unit: "kW" });
    } else if (domain === "load") {
      const totalLoad = domainPoints.reduce((s, p) => s + Number(p.load_capacity_kw || 0), 0);
      kpis.push({ label: "额定负荷合计", value: num(totalLoad, 0), unit: "kW", tone: "warn" });
    } else {
      kpis.push({ label: "存储库", value: "weather.db" });
    }
    U().renderKpiStrip(kpis);

    const headCols =
      domain === "weather"
        ? `<th>点位编号</th><th>气象站名称</th><th class="num">纬度</th><th class="num">经度</th><th>状态</th><th>操作</th>`
        : domain === "renewable"
        ? `<th>点位编号</th><th>名称</th><th>粒度</th><th>气象输入</th><th class="num">风电 / 光伏装机 (kW)</th><th>状态</th><th>操作</th>`
        : `<th>点位编号</th><th>名称</th><th>粒度</th><th>气象输入</th><th class="num">额定负荷 (kW)</th><th>状态</th><th>操作</th>`;

    const bodyRows = visiblePoints
      .map((pt) => {
        const actions = `
          <button type="button" class="btn-link" data-edit-pt="${esc(pt.id)}">编辑</button>
          <button type="button" class="btn-link danger" data-del-pt="${esc(pt.id)}">删除</button>
        `;
        const statusCell = `<span class="pill ${pt.enabled ? "ok" : "danger"}">${pt.enabled ? "启用" : "停用"}</span>`;
        if (domain === "weather") {
          return `<tr>
            <td><b>${esc(pt.id)}</b></td>
            <td>${esc(pt.name)}</td>
            <td class="num">${num(pt.lat, 4)}</td>
            <td class="num">${num(pt.lon, 4)}</td>
            <td>${statusCell}</td>
            <td>${actions}</td>
          </tr>`;
        }
        if (domain === "renewable") {
          return `<tr>
            <td><b>${esc(pt.id)}</b></td>
            <td>${esc(pt.name)}</td>
            <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
            <td>${pt.weather_point_id ? `<span class="pill">${esc(pt.weather_point_id)}</span>` : "自动"}</td>
            <td class="num">${num(pt.wind, 0)} / ${num(pt.pv, 0)}</td>
            <td>${statusCell}</td>
            <td>${actions}</td>
          </tr>`;
        }
        return `<tr>
          <td><b>${esc(pt.id)}</b></td>
          <td>${esc(pt.name)}</td>
          <td><span class="pill accent">${esc(t(`scope.${pt.scope_level || "grid"}`))}</span></td>
          <td>${pt.weather_point_id ? `<span class="pill">${esc(pt.weather_point_id)}</span>` : "自动"}</td>
          <td class="num">${num(pt.load_capacity_kw, 0)}</td>
          <td>${statusCell}</td>
          <td>${actions}</td>
        </tr>`;
      })
      .join("");

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <section class="panel" style="flex:1 1 0;min-height:0">
        <div class="panel-head">
          <h2>${esc(domainMeta.label)}点位定义 (${visiblePoints.length})</h2>
          <div class="panel-head-actions">
            ${domain !== "weather" ? `
              <div class="seg-group" id="ptScopeSeg">
                ${["all", "grid", "group", "unit"].map((sc) => `<button type="button" class="seg-btn ${scopeFilter === sc ? "active" : ""}" data-scope="${sc}">${esc(t(`scope.${sc}`))}</button>`).join("")}
              </div>
            ` : ""}
            <button type="button" class="btn btn-primary" id="addPointBtn">＋ 新增${esc(domainMeta.shortLabel)}点</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr>${headCols}</tr></thead>
            <tbody>${bodyRows || `<tr><td colspan="7" class="empty-cell">暂无点位</td></tr>`}</tbody>
          </table>
        </div>
      </section>
    `;

    stage.querySelectorAll("#ptScopeSeg [data-scope]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.pointScopeFilter = btn.dataset.scope;
        renderDomainPoints(ctx);
      });
    });
    document.getElementById("addPointBtn")?.addEventListener("click", () => {
      ctx.openPointModal(null, domain, async () => {
        await ctx.reloadMeta();
        renderDomainPoints(ctx);
      });
    });
    stage.querySelectorAll("[data-edit-pt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pt = state.points.find((x) => x.id === btn.dataset.editPt);
        if (!pt) return;
        ctx.openPointModal(pt, domain, async () => {
          await ctx.reloadMeta();
          renderDomainPoints(ctx);
        });
      });
    });
    stage.querySelectorAll("[data-del-pt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.dataset.delPt;
        ctx.confirmDanger("确认删除预测点", `将永久删除预测点 ${id} 及其历史关联记录，是否继续？`, async () => {
          await fetch(`/api/points/${encodeURIComponent(id)}`, { method: "DELETE" });
          ctx.toast(`已删除点位 ${id}`, "ok");
          await ctx.reloadMeta();
          renderDomainPoints(ctx);
        });
      });
    });
  }

  /* ==================== 2. 模型训练 (/training) ==================== */
  async function renderDomainTraining(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const backendKind = domain === "weather" ? "weather" : "energy";
    const pointId = state.selectedPoint;
    const horizon = state.activeHorizon || "day_ahead";
    const [modelsRes, trRes] = await Promise.all([
      api.get(`/api/models?point_id=${encodeURIComponent(pointId)}&limit=40`),
      api.get(`/api/training-runs?point_id=${encodeURIComponent(pointId)}&limit=30`),
    ]);
    const models = (modelsRes.models || []).filter((m) => !m.target_kind || m.target_kind === backendKind || m.target_kind === "combined");
    const runs = (trRes.training_runs || []).filter((r) => !r.target_kind || r.target_kind === backendKind || r.target_kind === "combined");

    U().renderKpiStrip([
      { label: "训练点位", value: `${pointId} · ${state.pointName(pointId)}`, tone: "accent" },
      { label: "训练目标", value: TARGETS_BY_DOMAIN[domain].join(", ") },
      { label: "当前周期", value: t(`horizon.${horizon}`) },
      { label: "已注册模型", value: String(models.length), tone: "ok" },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head" style="margin:0">
            <h2>${esc(domainMeta.label)}模型训练</h2>
            <div class="panel-head-actions">
              <select id="trStrategySel" class="ctrl" style="width:180px">
                ${STRATEGIES.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}
              </select>
              <select id="trWinSel" class="ctrl" style="width:130px">
                <option value="14">训练窗 14 天</option>
                <option value="30" selected>训练窗 30 天</option>
                <option value="90">训练窗 90 天</option>
              </select>
              <button type="button" class="btn btn-primary" id="trRunBtn">▶ 开始训练</button>
            </div>
          </div>
        </section>

        <div class="split-2">
          <section class="panel">
            <div class="panel-head"><h2>模型版本台账 (${models.length})</h2></div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>模型 ID</th><th>算法</th><th>周期</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${models
                    .map((m) => `<tr>
                      <td><b>${esc((m.model_id || "").slice(-10))}</b></td>
                      <td>${esc(m.strategy || m.model_name || "—")}</td>
                      <td>${esc(t(`horizon.${m.horizon || horizon}`))}</td>
                      <td><span class="pill ${m.is_active ? "ok" : ""}">${m.is_active ? "生效" : "归档"}</span></td>
                      <td><button type="button" class="btn-link" data-upd-model="${esc(m.model_id)}">滚动更新</button></td>
                    </tr>`)
                    .join("") || `<tr><td colspan="5" class="empty-cell">暂无已训练模型</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head"><h2>训练执行记录 (${runs.length})</h2></div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>训练任务</th><th>周期</th><th>状态</th><th class="num">样本数</th><th>完成时间</th></tr></thead>
                <tbody>
                  ${runs
                    .map((r) => `<tr>
                      <td><b>${esc((r.training_id || "").slice(-10))}</b></td>
                      <td>${esc(t(`horizon.${r.horizon || horizon}`))}</td>
                      <td>${U().statusPill(r.status || "success")}</td>
                      <td class="num">${r.sample_count ?? "—"}</td>
                      <td class="num">${U().fmtTs(r.finished_at || r.started_at)}</td>
                    </tr>`)
                    .join("") || `<tr><td colspan="5" class="empty-cell">暂无训练记录</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    document.getElementById("trRunBtn")?.addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try {
        const days = Number(document.getElementById("trWinSel").value || 30);
        await api.post("/api/train", {
          point_id: pointId,
          horizon,
          target_kind: backendKind,
          strategy: document.getElementById("trStrategySel").value,
          window_size: Math.min(672, Math.max(96, days * 24)),
        });
        ctx.toast(`已完成 ${pointId} 的${domainMeta.label}模型训练`, "ok");
        renderDomainTraining(ctx);
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });

    stage.querySelectorAll("[data-upd-model]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api.post("/api/model-update", {
            point_id: pointId,
            target_kind: backendKind,
            horizon,
            window_size: 672,
            strategy: document.getElementById("trStrategySel")?.value || "hybrid_ridge",
          });
          ctx.toast("模型已滚动更新", "ok");
          renderDomainTraining(ctx);
        } catch (err) {
          ctx.toast(err.message, "error");
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  /* ==================== 3. 算法启动 (/launch) ==================== */
  async function renderDomainLaunch(ctx) {
    const { state, api, domain, domainMeta } = ctx;
    const backendKind = domain === "weather" ? "weather" : "energy";
    const enabledPts = state.pointsForDomain(domain).filter((p) => p.enabled);
    const allowedIds = new Set(enabledPts.map((p) => p.id));
    const horizon = state.activeHorizon || "day_ahead";
    const [runsRes, schRes] = await Promise.all([api.get("/api/runs?limit=60"), api.get("/api/schedules")]);
    const runs = (runsRes.runs || []).filter((r) => (r.forecast_kind === backendKind || r.forecast_kind === "combined") && (!allowedIds.size || allowedIds.has(r.point_id)));
    const schedules = (schRes.schedules || []).filter((s) => s.forecast_kind === backendKind || s.forecast_kind === "combined");

    U().renderKpiStrip([
      { label: "当前业务域", value: domainMeta.label, tone: "accent" },
      { label: `可启动${domainMeta.shortLabel}点`, value: String(enabledPts.length), tone: "ok" },
      { label: "近期执行次数", value: String(runs.length) },
      { label: "定时计划", value: `${schedules.filter((s) => s.enabled).length}/${schedules.length}` },
    ]);

    const stage = document.getElementById("viewStage");
    stage.innerHTML = `
      <div class="stack-top-bottom">
        <section class="panel compact-form-panel">
          <div class="panel-head">
            <h2>${esc(domainMeta.label)}手动启动</h2>
            <div class="panel-head-actions">
              <div class="seg-group" id="launchHorSeg">
                ${[
                  { id: "week_ahead", label: "周前 7d" },
                  { id: "day_ahead", label: "日前 24h" },
                  { id: "ultrashort", label: "日内 4h" },
                ].map((h) => `<button type="button" class="seg-btn ${horizon === h.id ? "active" : ""}" data-lh="${h.id}">${h.label}</button>`).join("")}
              </div>
              <button type="button" class="btn btn-primary" id="launchExecBtn">▶ 启动所选点预测</button>
            </div>
          </div>
          <div class="check-grid" id="launchGrid">
            ${enabledPts
              .map((pt, i) => `<label class="check-tile ${i < 3 ? "is-checked" : ""}">
                <input type="checkbox" value="${esc(pt.id)}" ${i < 3 ? "checked" : ""}>
                <span class="tile-text">
                  <b>${esc(pt.name)}</b>
                  <small>${esc(pt.id)}${domain !== "weather" && pt.weather_point_id ? ` · 气象输入 ${esc(pt.weather_point_id)}` : ""}</small>
                </span>
              </label>`)
              .join("") || `<div style="color:var(--text-secondary)">当前域无可用启用点位</div>`}
          </div>
        </section>

        <div class="split-2">
          <section class="panel">
            <div class="panel-head">
              <h2>自动定时计划 (${schedules.length})</h2>
              <button type="button" class="btn" id="launchAddSchBtn">＋ 新增定时</button>
            </div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>任务名称</th><th>周期</th><th class="num">频率</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  ${schedules
                    .map((s) => `<tr>
                      <td><b>${esc(s.name)}</b></td>
                      <td>${esc(t(`horizon.${s.horizon}`))}</td>
                      <td class="num">${s.cadence_minutes}m</td>
                      <td><span class="pill ${s.enabled ? "ok" : "danger"}">${s.enabled ? "启用" : "停用"}</span></td>
                      <td>
                        <button type="button" class="btn-link" data-tog-sch="${esc(s.schedule_id)}" data-en="${s.enabled ? "0" : "1"}">${s.enabled ? "停用" : "启用"}</button>
                        <button type="button" class="btn-link danger" data-del-sch="${esc(s.schedule_id)}">删除</button>
                      </td>
                    </tr>`)
                    .join("") || `<tr><td colspan="5" class="empty-cell">暂无定时计划</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>

          <section class="panel">
            <div class="panel-head"><h2>近期执行记录 (${runs.length})</h2></div>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>点位</th><th>周期</th><th>状态</th><th class="num">入库行</th><th>时间</th></tr></thead>
                <tbody>
                  ${runs
                    .slice(0, 18)
                    .map((r) => `<tr>
                      <td><b>${esc(state.pointName(r.point_id))}</b></td>
                      <td>${esc(t(`horizon.${r.horizon}`))}</td>
                      <td>${U().statusPill(r.status)}</td>
                      <td class="num">${r.rows_written ?? 0}</td>
                      <td class="num">${U().fmtTs(r.finished_at || r.started_at)}</td>
                    </tr>`)
                    .join("") || `<tr><td colspan="5" class="empty-cell">暂无执行记录</td></tr>`}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    `;

    stage.querySelectorAll("#launchGrid input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => cb.closest(".check-tile")?.classList.toggle("is-checked", cb.checked));
    });
    stage.querySelectorAll("#launchHorSeg [data-lh]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.activeHorizon = btn.dataset.lh;
        renderDomainLaunch(ctx);
      });
    });
    document.getElementById("launchExecBtn")?.addEventListener("click", async (e) => {
      const picked = [...stage.querySelectorAll("#launchGrid input:checked")].map((cb) => cb.value);
      if (!picked.length) { ctx.toast("请至少勾选 1 个预测点", "warn"); return; }
      e.currentTarget.disabled = true;
      try {
        await api.post("/api/run", { point_ids: picked, horizon: state.activeHorizon, kind: backendKind, trigger: "manual" });
        ctx.toast(`已完成 ${picked.length} 个点位的${domainMeta.label}计算`, "ok");
        renderDomainLaunch(ctx);
      } catch (err) {
        ctx.toast(err.message, "error");
      } finally {
        e.currentTarget.disabled = false;
      }
    });
    document.getElementById("launchAddSchBtn")?.addEventListener("click", () => {
      ctx.openScheduleModal(state.activeHorizon || "day_ahead", backendKind, enabledPts, () => renderDomainLaunch(ctx));
    });
    stage.querySelectorAll("[data-tog-sch]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sch = schedules.find((x) => x.schedule_id === btn.dataset.togSch);
        if (!sch) return;
        await api.post("/api/schedules", { ...sch, enabled: btn.dataset.en === "1" });
        ctx.toast("定时任务状态已更新", "ok");
        renderDomainLaunch(ctx);
      });
    });
    stage.querySelectorAll("[data-del-sch]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.dataset.delSch;
        ctx.confirmDanger("确认删除定时任务", `确定要删除定时任务 ${sid} 吗？`, async () => {
          await fetch(`/api/schedules/${encodeURIComponent(sid)}`, { method: "DELETE" });
          ctx.toast("定时任务已删除", "ok");
          renderDomainLaunch(ctx);
        });
      });
    });
  }

  window.ForecastModelingViews = {
    renderDomainPoints,
    renderDomainTraining,
    renderDomainLaunch,
  };
})();
