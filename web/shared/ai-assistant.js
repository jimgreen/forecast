/* 南极考察站新能源预测平台 · DeepSeek + Agent Harness AI 助手弹窗控制器 */
(() => {
  "use strict";

  const SESSION_KEY = "forecast.aiSessionId.v1";
  const I = () => window.ForecastI18n;
  const App = () => window.ForecastApp;
  const t = (k, p) => (I() ? I().t(k, p) : k);
  const esc = (v) =>
    String(v ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[c]));

  const aiState = {
    open: false,
    wide: false,
    configOpen: false,
    busy: false,
    sessionId: (() => {
      try {
        return localStorage.getItem(SESSION_KEY) || "";
      } catch (_) {
        return "";
      }
    })(),
    config: {
      mode: "offline_harness",
      model: "deepseek-chat",
      base_url: "https://api.deepseek.com",
      has_api_key: false,
      api_key_masked: "",
      max_steps: 6,
      require_approval_for_write: true,
      tools_count: 14,
    },
    messages: [],
  };

  function getPageContext() {
    const app = App();
    const st = app ? app.state : null;
    const domain = st?.activeDomain || "renewable";
    const pointId = st?.selectedPoint || (domain === "weather" ? "P008" : "P001");
    const horizon = st?.activeHorizon || "day_ahead";
    const route = st?.currentRoute?.path || window.location.pathname || "/home";
    const dateInput = document.querySelector("#ctxEvalDate, #monDateInput, #scrDateInput, input[type='date']");
    const dateVal = dateInput && dateInput.value ? dateInput.value : "";
    return {
      route,
      domain,
      point_id: pointId,
      horizon,
      date: dateVal || null,
    };
  }

  async function apiReq(url, opts = {}) {
    const resp = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (_) {
      throw new Error(`HTTP ${resp.status}: ${text.slice(0, 120)}`);
    }
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  }

  /** 安全轻量 Markdown 渲染（支持标题、加粗、行内代码、列表、引用与标准表格）。 */
  function renderMarkdown(md) {
    const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
    const htmlParts = [];
    let inList = false;
    let i = 0;

    const inlineFmt = (s) =>
      esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

    const closeList = () => {
      if (inList) {
        htmlParts.push("</ul>");
        inList = false;
      }
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) {
        closeList();
        i += 1;
        continue;
      }
      // Markdown 表格识别
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|\s*:?-{2,}/.test(lines[i + 1].trim())) {
        closeList();
        const parseRow = (rowStr) =>
          rowStr
            .trim()
            .replace(/^\|/, "")
            .replace(/\|$/, "")
            .split("|")
            .map((c) => c.trim());
        const headers = parseRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(parseRow(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${inlineFmt(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows
          .map((r) => `<tr>${headers.map((_, ci) => `<td>${inlineFmt(r[ci] ?? "")}</td>`).join("")}</tr>`)
          .join("")}</tbody>`;
        htmlParts.push(`<table class="ai-md-table">${thead}${tbody}</table>`);
        continue;
      }
      if (trimmed.startsWith("### ")) {
        closeList();
        htmlParts.push(`<h4>${inlineFmt(trimmed.slice(4))}</h4>`);
      } else if (trimmed.startsWith("## ")) {
        closeList();
        htmlParts.push(`<h3>${inlineFmt(trimmed.slice(3))}</h3>`);
      } else if (trimmed.startsWith("> ")) {
        closeList();
        htmlParts.push(`<blockquote>${inlineFmt(trimmed.slice(2))}</blockquote>`);
      } else if (/^[-*]\s+/.test(trimmed)) {
        if (!inList) {
          htmlParts.push("<ul>");
          inList = true;
        }
        htmlParts.push(`<li>${inlineFmt(trimmed.replace(/^[-*]\s+/, ""))}</li>`);
      } else {
        closeList();
        htmlParts.push(`<p>${inlineFmt(trimmed)}</p>`);
      }
      i += 1;
    }
    closeList();
    return htmlParts.join("");
  }

  function renderDialogShell() {
    const dlg = document.getElementById("aiAssistantDialog");
    if (!dlg) return;
    const ctx = getPageContext();
    const isLive = aiState.config.mode === "deepseek" && aiState.config.has_api_key;
    const modeLabel = isLive
      ? `${t("ai.mode.deepseek")} · ${aiState.config.model}`
      : t("ai.mode.offline");

    dlg.classList.toggle("is-wide", aiState.wide);
    dlg.innerHTML = `
      <div class="ai-head" id="aiDragHandle">
        <div class="ai-head-left">
          <span class="ai-head-title">${esc(t("ai.title"))}</span>
          <span class="ai-mode-pill ${isLive ? "is-live" : "is-offline"}" id="aiModePill">${esc(modeLabel)}</span>
        </div>
        <div class="ai-head-actions">
          <button type="button" class="ai-hbtn ${aiState.configOpen ? "active" : ""}" id="aiCfgToggleBtn" title="${esc(t("ai.config"))}">⚙</button>
          <button type="button" class="ai-hbtn" id="aiResetBtn" title="${esc(t("ai.reset"))}">↺</button>
          <button type="button" class="ai-hbtn ${aiState.wide ? "active" : ""}" id="aiWideBtn" title="${esc(t("ai.expand"))}">⇔</button>
          <button type="button" class="ai-hbtn" id="aiCloseBtn" title="${esc(t("ai.close"))}">×</button>
        </div>
      </div>

      <div class="ai-ctx-strip">
        <div class="ai-ctx-tags">
          <span class="ai-ctx-chip">${esc(ctx.domain)}</span>
          <span class="ai-ctx-chip">${esc(ctx.point_id)}</span>
          <span class="ai-ctx-chip">${esc(ctx.horizon)}</span>
          <span class="ai-ctx-chip">${esc(ctx.route)}</span>
        </div>
        <span style="font-family:var(--font-mono);font-size:11px">MCP ${esc(aiState.config.tools_count || 14)}T</span>
      </div>

      <form class="ai-cfg-panel" id="aiCfgPanel" ${aiState.configOpen ? "" : "hidden"}>
        <div class="ai-cfg-field">
          <label for="aiCfgModel">${esc(t("ai.cfg.model"))}</label>
          <select id="aiCfgModel">
            <option value="deepseek-chat" ${aiState.config.model === "deepseek-chat" ? "selected" : ""}>deepseek-chat</option>
            <option value="deepseek-reasoner" ${aiState.config.model === "deepseek-reasoner" ? "selected" : ""}>deepseek-reasoner</option>
          </select>
        </div>
        <div class="ai-cfg-field">
          <label for="aiCfgMaxSteps">${esc(t("ai.cfg.maxSteps"))}</label>
          <select id="aiCfgMaxSteps">
            ${[4, 6, 8, 10]
              .map((n) => `<option value="${n}" ${Number(aiState.config.max_steps) === n ? "selected" : ""}>${n}</option>`)
              .join("")}
          </select>
        </div>
        <div class="ai-cfg-field full">
          <label for="aiCfgBaseUrl">${esc(t("ai.cfg.baseUrl"))}</label>
          <input id="aiCfgBaseUrl" type="text" value="${esc(aiState.config.base_url || "https://api.deepseek.com")}">
        </div>
        <div class="ai-cfg-field full">
          <label for="aiCfgApiKey">${esc(t("ai.cfg.apiKey"))} ${aiState.config.has_api_key ? `(${esc(aiState.config.api_key_masked)})` : ""}</label>
          <input id="aiCfgApiKey" type="password" autocomplete="off" placeholder="${esc(t("ai.cfg.apiKeyPh"))}">
        </div>
        <label class="ai-cfg-check">
          <input id="aiCfgApproval" type="checkbox" ${aiState.config.require_approval_for_write !== false ? "checked" : ""}>
          <span>${esc(t("ai.cfg.approval"))}</span>
        </label>
        <div class="ai-cfg-foot">
          <span class="ai-cfg-status" id="aiCfgStatus">${aiState.config.has_api_key ? "DeepSeek Key 已配置" : "离线 Harness 就绪"}</span>
          <div style="display:inline-flex;gap:5px">
            ${aiState.config.has_api_key ? `<button type="button" class="ai-hbtn" id="aiCfgClearKeyBtn">${esc(t("ai.cfg.clearKey"))}</button>` : ""}
            <button type="button" class="ai-hbtn" id="aiCfgTestBtn">${esc(t("ai.cfg.test"))}</button>
            <button type="submit" class="ai-send-btn" style="height:24px;padding:0 9px;font-size:11.5px">${esc(t("ai.cfg.save"))}</button>
          </div>
        </div>
      </form>

      <div class="ai-quick-bar" id="aiQuickBar">
        <button type="button" class="ai-quick-chip" data-quick="dispatch">${esc(t("ai.quick.dispatch"))}</button>
        <button type="button" class="ai-quick-chip" data-quick="eval">${esc(t("ai.quick.eval"))}</button>
        <button type="button" class="ai-quick-chip" data-quick="nwp">${esc(t("ai.quick.nwp"))}</button>
        <button type="button" class="ai-quick-chip" data-quick="run">${esc(t("ai.quick.run"))}</button>
      </div>

      <div class="ai-messages" id="aiMessages"></div>

      <form class="ai-input-bar" id="aiInputForm">
        <textarea class="ai-input" id="aiPromptInput" rows="1" placeholder="${esc(t("ai.placeholder"))}" ${aiState.busy ? "disabled" : ""}></textarea>
        <button type="submit" class="ai-send-btn" id="aiSendBtn" ${aiState.busy ? "disabled" : ""}>${esc(t("ai.send"))}</button>
      </form>
    `;

    bindDialogEvents(dlg);
    renderMessages();
  }

  function renderMessages() {
    const box = document.getElementById("aiMessages");
    if (!box) return;
    if (!aiState.messages.length) {
      const ctx = getPageContext();
      box.innerHTML = `
        <div class="ai-msg assistant">
          <div class="ai-bubble">
            <h4>${esc(ctx.point_id)} · ${esc(ctx.domain)} · ${esc(ctx.horizon)}</h4>
            <p>已挂载 <strong>${esc(aiState.config.tools_count || 14)}</strong> 个 <code>forecast_*</code> 工具（只读直查，写库/模型变更需人工审批）。点击上方快捷指令或直接提问。</p>
          </div>
        </div>
      `;
      return;
    }

    box.innerHTML = aiState.messages
      .map((m, idx) => {
        if (m.role === "user") {
          return `<div class="ai-msg user"><div class="ai-bubble">${esc(m.content)}</div></div>`;
        }
        const reasonHtml = m.reasoning
          ? `<details class="ai-reason-box"><summary>${esc(t("ai.reasoning.label"))}</summary><div class="ai-reason-body">${esc(m.reasoning)}</div></details>`
          : "";
        const traceList = Array.isArray(m.tool_trace) ? m.tool_trace : [];
        const traceHtml = traceList.length
          ? `<details class="ai-trace-box"><summary>${esc(t("ai.trace.label"))} (${traceList.length})</summary><div class="ai-trace-list">${traceList
              .map(
                (tr) =>
                  `<div class="ai-trace-item ${tr.status === "error" ? "is-err" : tr.status === "rejected" ? "is-rej" : ""}">` +
                  `<span class="ai-trace-name">${esc(tr.tool)}</span>` +
                  `<span class="ai-trace-sum" title="${esc(tr.summary)}">${esc(tr.summary)}</span>` +
                  `<span class="ai-trace-ms">${esc(tr.duration_ms ?? 0)}ms</span>` +
                  `</div>`
              )
              .join("")}</div></details>`
          : "";

        const approvals = Array.isArray(m.pending_approvals) ? m.pending_approvals : [];
        const approvalsHtml = approvals
          .map((ap) => {
            const isHigh = ap.destructive || ap.risk_level === "high_risk_write";
            const doneState = ap._decision;
            return `
              <div class="ai-approval-card ${isHigh ? "is-high" : ""}" data-approval-id="${esc(ap.approval_id)}" data-msg-idx="${idx}">
                <div class="ai-approval-head">
                  <span>${esc(ap.title || ap.tool)}</span>
                  <span class="ai-approval-badge">${esc(isHigh ? t("ai.approve.high") : t("ai.approve.write"))}</span>
                </div>
                <pre class="ai-approval-args">${esc(JSON.stringify(ap.arguments || {}, null, 2))}</pre>
                <div class="ai-approval-impact">${esc(ap.impact || "")}</div>
                <div class="ai-approval-btns">
                  ${
                    doneState
                      ? `<span style="font-size:11.5px;font-weight:600">${esc(doneState === "approved" ? t("ai.approve.done") : t("ai.approve.rejected"))}</span>`
                      : `<button type="button" class="ai-btn-cancel" data-apr-act="reject" data-apr-id="${esc(ap.approval_id)}">${esc(t("ai.approve.reject"))}</button>
                         <button type="button" class="ai-btn-confirm" data-apr-act="approve" data-apr-id="${esc(ap.approval_id)}">${esc(t("ai.approve.confirm"))}</button>`
                  }
                </div>
              </div>
            `;
          })
          .join("");

        const actions = Array.isArray(m.ui_actions) ? m.ui_actions : [];
        const actionsHtml = actions.length
          ? `<div class="ai-action-row">${actions
              .map(
                (a, ai) =>
                  `<button type="button" class="ai-action-btn" data-ui-msg="${idx}" data-ui-idx="${ai}">${esc(a.label)}</button>`
              )
              .join("")}</div>`
          : "";

        return `
          <div class="ai-msg assistant">
            ${reasonHtml}
            ${traceHtml}
            <div class="ai-bubble">${m.loading ? `<span style="color:var(--text-secondary)">${esc(t("ai.thinking"))}</span>` : renderMarkdown(m.content)}</div>
            ${approvalsHtml}
            ${actionsHtml}
          </div>
        `;
      })
      .join("");

    // 绑定审批按钮与联动按钮
    box.querySelectorAll("[data-apr-act]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const aprId = btn.dataset.aprId;
        const approved = btn.dataset.aprAct === "approve";
        handleApprovalDecision(aprId, approved);
      });
    });
    box.querySelectorAll("[data-ui-msg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const m = aiState.messages[Number(btn.dataset.uiMsg)];
        const act = m?.ui_actions?.[Number(btn.dataset.uiIdx)];
        if (act) executeUiAction(act);
      });
    });

    // 若出现新的未处理审批卡片，默认聚焦「取消」安全项（符合高危操作安全规则）
    const pendingCancel = box.querySelector(".ai-approval-card .ai-btn-cancel");
    if (pendingCancel) pendingCancel.focus();

    box.scrollTop = box.scrollHeight;
  }

  async function executeUiAction(act) {
    const app = App();
    if (!app) return;
    if (act.type === "refresh") {
      await app.reloadMeta();
      await app.renderCurrentRoute();
      return;
    }
    if (act.type === "navigate") {
      if (act.point_id) {
        app.state.selectedPoint = act.point_id;
        if (act.domain && app.state.selectedPointByDomain) {
          app.state.selectedPointByDomain[act.domain] = act.point_id;
        }
      }
      if (act.log_tab) app.state._pendingLogTab = act.log_tab;
      if (act.domain && act.domain !== app.state.activeDomain) {
        app.switchDomain(act.domain, { skipRender: true });
      }
      app.navigate(act.route || "/home");
    }
  }

  async function sendMessage(text) {
    const msg = String(text || "").trim();
    if (!msg || aiState.busy) return;
    aiState.busy = true;
    aiState.messages.push({ role: "user", content: msg });
    const loadingEntry = { role: "assistant", content: "", loading: true };
    aiState.messages.push(loadingEntry);
    renderMessages();
    const sendBtn = document.getElementById("aiSendBtn");
    const inputEl = document.getElementById("aiPromptInput");
    if (sendBtn) sendBtn.disabled = true;
    if (inputEl) {
      inputEl.value = "";
      inputEl.disabled = true;
    }

    try {
      const res = await apiReq("/api/ai/chat", {
        method: "POST",
        body: JSON.stringify({
          session_id: aiState.sessionId || null,
          message: msg,
          context: getPageContext(),
        }),
      });
      if (res.session_id) {
        aiState.sessionId = res.session_id;
        try {
          localStorage.setItem(SESSION_KEY, res.session_id);
        } catch (_) {}
      }
      const idx = aiState.messages.indexOf(loadingEntry);
      const finalMsg = {
        role: "assistant",
        content: res.reply || "—",
        reasoning: res.reasoning || null,
        tool_trace: res.tool_trace || [],
        pending_approvals: res.pending_approvals || [],
        ui_actions: res.ui_actions || [],
      };
      if (idx >= 0) aiState.messages[idx] = finalMsg;
      else aiState.messages.push(finalMsg);

      if (res.refresh_required && App()) {
        await App().reloadMeta();
        await App().renderCurrentRoute();
      }
    } catch (err) {
      const idx = aiState.messages.indexOf(loadingEntry);
      const errMsg = { role: "assistant", content: `> 请求失败：${err.message || err}` };
      if (idx >= 0) aiState.messages[idx] = errMsg;
    } finally {
      aiState.busy = false;
      renderMessages();
      const sBtn = document.getElementById("aiSendBtn");
      const iEl = document.getElementById("aiPromptInput");
      if (sBtn) sBtn.disabled = false;
      if (iEl) {
        iEl.disabled = false;
        iEl.focus();
      }
    }
  }

  async function handleApprovalDecision(approvalId, approved) {
    if (aiState.busy) return;
    aiState.busy = true;
    // 禁用该审批卡片按钮，防止重复点击
    document.querySelectorAll(`[data-apr-id="${CSS.escape(approvalId)}"]`).forEach((el) => {
      el.disabled = true;
    });
    const loadingEntry = { role: "assistant", content: "", loading: true };
    aiState.messages.push(loadingEntry);
    renderMessages();

    try {
      const res = await apiReq("/api/ai/approve", {
        method: "POST",
        body: JSON.stringify({ approval_id: approvalId, approved }),
      });
      // 标记原审批卡片最终状态
      for (const m of aiState.messages) {
        if (Array.isArray(m.pending_approvals)) {
          for (const ap of m.pending_approvals) {
            if (ap.approval_id === approvalId) ap._decision = approved ? "approved" : "rejected";
          }
        }
      }
      const idx = aiState.messages.indexOf(loadingEntry);
      const finalMsg = {
        role: "assistant",
        content: res.reply || "—",
        reasoning: res.reasoning || null,
        tool_trace: res.tool_trace || [],
        pending_approvals: res.pending_approvals || [],
        ui_actions: res.ui_actions || [],
      };
      if (idx >= 0) aiState.messages[idx] = finalMsg;
      if (res.refresh_required && App()) {
        await App().reloadMeta();
        await App().renderCurrentRoute();
      }
    } catch (err) {
      const idx = aiState.messages.indexOf(loadingEntry);
      if (idx >= 0) aiState.messages[idx] = { role: "assistant", content: `> 审批执行失败：${err.message || err}` };
    } finally {
      aiState.busy = false;
      renderMessages();
    }
  }

  function bindDialogEvents(dlg) {
    dlg.querySelector("#aiCloseBtn")?.addEventListener("click", () => setOpen(false));
    dlg.querySelector("#aiWideBtn")?.addEventListener("click", () => {
      aiState.wide = !aiState.wide;
      renderDialogShell();
    });
    dlg.querySelector("#aiCfgToggleBtn")?.addEventListener("click", () => {
      aiState.configOpen = !aiState.configOpen;
      renderDialogShell();
    });
    dlg.querySelector("#aiResetBtn")?.addEventListener("click", async () => {
      if (aiState.sessionId) {
        await apiReq("/api/ai/session/reset", {
          method: "POST",
          body: JSON.stringify({ session_id: aiState.sessionId }),
        }).catch(() => {});
      }
      aiState.sessionId = "";
      try {
        localStorage.removeItem(SESSION_KEY);
      } catch (_) {}
      aiState.messages = [];
      renderMessages();
    });

    // 快捷指令芯片
    dlg.querySelectorAll("[data-quick]").forEach((chip) => {
      chip.addEventListener("click", () => {
        const ctx = getPageContext();
        const kind = chip.dataset.quick;
        const prompts = {
          dispatch: `生成 ${ctx.point_id} 的 ${ctx.horizon} 调度简报，列出风光负荷峰值、P10/P90 区间与建议储能旋转备用裕度`,
          eval: `对 ${ctx.point_id}（${ctx.domain} 域）做五模型精度诊断与四线监视误差分析`,
          nwp: "分析气象站 P008 的 5 路 NWP 赛马排名与本地微气象校准效果",
          run: `触发 ${ctx.point_id}（${ctx.domain} 域）的日前预测计算`,
        };
        sendMessage(prompts[kind] || prompts.dispatch);
      });
    });

    // 输入表单
    const input = dlg.querySelector("#aiPromptInput");
    const form = dlg.querySelector("#aiInputForm");
    if (input) {
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendMessage(input.value);
        }
      });
    }
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      sendMessage(input ? input.value : "");
    });

    // 配置表单（保存、测试连通、清除 Key）
    const cfgForm = dlg.querySelector("#aiCfgPanel");
    const statusEl = dlg.querySelector("#aiCfgStatus");
    const readCfgForm = () => ({
      model: dlg.querySelector("#aiCfgModel")?.value || "deepseek-chat",
      max_steps: Number(dlg.querySelector("#aiCfgMaxSteps")?.value || 6),
      base_url: dlg.querySelector("#aiCfgBaseUrl")?.value?.trim() || "https://api.deepseek.com",
      api_key: dlg.querySelector("#aiCfgApiKey")?.value?.trim() || "",
      require_approval_for_write: Boolean(dlg.querySelector("#aiCfgApproval")?.checked),
    });

    cfgForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const saved = await apiReq("/api/ai/config", {
          method: "POST",
          body: JSON.stringify(readCfgForm()),
        });
        aiState.config = saved;
        aiState.configOpen = false;
        renderDialogShell();
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = err.message || String(err);
          statusEl.className = "ai-cfg-status err";
        }
      }
    });

    dlg.querySelector("#aiCfgTestBtn")?.addEventListener("click", async () => {
      if (statusEl) {
        statusEl.textContent = "测试中…";
        statusEl.className = "ai-cfg-status";
      }
      try {
        const res = await apiReq("/api/ai/test", {
          method: "POST",
          body: JSON.stringify(readCfgForm()),
        });
        if (statusEl) {
          statusEl.textContent = res.ok ? `连通正常 · ${res.latency_ms}ms` : res.error || "连接失败";
          statusEl.className = `ai-cfg-status ${res.ok ? "ok" : "err"}`;
        }
      } catch (err) {
        if (statusEl) {
          statusEl.textContent = err.message || String(err);
          statusEl.className = "ai-cfg-status err";
        }
      }
    });

    dlg.querySelector("#aiCfgClearKeyBtn")?.addEventListener("click", async () => {
      const saved = await apiReq("/api/ai/config", {
        method: "POST",
        body: JSON.stringify({ clear_api_key: true }),
      }).catch(() => null);
      if (saved) {
        aiState.config = saved;
        renderDialogShell();
      }
    });

    // 标题栏拖拽定位
    const handle = dlg.querySelector("#aiDragHandle");
    if (handle) {
      handle.addEventListener("mousedown", (e) => {
        if (e.target.closest("button")) return;
        const rect = dlg.getBoundingClientRect();
        const offsetX = e.clientX - rect.left;
        const offsetY = e.clientY - rect.top;
        dlg.style.right = "auto";
        dlg.style.bottom = "auto";
        dlg.style.left = `${rect.left}px`;
        dlg.style.top = `${rect.top}px`;
        const onMove = (ev) => {
          const nx = Math.max(8, Math.min(window.innerWidth - dlg.offsetWidth - 8, ev.clientX - offsetX));
          const ny = Math.max(44, Math.min(window.innerHeight - 60, ev.clientY - offsetY));
          dlg.style.left = `${nx}px`;
          dlg.style.top = `${ny}px`;
        };
        const onUp = () => {
          document.removeEventListener("mousemove", onMove);
          document.removeEventListener("mouseup", onUp);
        };
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
    }
  }

  async function refreshConfig() {
    try {
      aiState.config = await apiReq("/api/ai/config");
    } catch (_) {}
  }

  async function setOpen(nextOpen) {
    aiState.open = Boolean(nextOpen);
    const dlg = document.getElementById("aiAssistantDialog");
    const btn = document.getElementById("aiAssistantBtn");
    const fab = document.getElementById("aiFabBtn");
    if (btn) btn.setAttribute("aria-expanded", String(aiState.open));
    if (fab) fab.hidden = aiState.open;
    if (!dlg) return;
    dlg.hidden = !aiState.open;
    if (aiState.open) {
      await refreshConfig();
      renderDialogShell();
      dlg.querySelector("#aiPromptInput")?.focus();
    }
  }

  function init() {
    const topBtn = document.getElementById("aiAssistantBtn");
    const fabBtn = document.getElementById("aiFabBtn");
    topBtn?.addEventListener("click", () => setOpen(!aiState.open));
    fabBtn?.addEventListener("click", () => setOpen(true));

    document.addEventListener("keydown", (e) => {
      if (e.altKey && (e.key === "a" || e.key === "A")) {
        e.preventDefault();
        setOpen(!aiState.open);
      } else if (e.key === "Escape" && aiState.open) {
        setOpen(false);
      }
    });

    window.addEventListener("forecast:langchange", () => {
      if (aiState.open) renderDialogShell();
    });
    window.addEventListener("popstate", () => {
      if (aiState.open) renderDialogShell();
    });

    window.ForecastAIAssistant = {
      open: () => setOpen(true),
      close: () => setOpen(false),
      toggle: () => setOpen(!aiState.open),
      send: sendMessage,
      state: aiState,
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
