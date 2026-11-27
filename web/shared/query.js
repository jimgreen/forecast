/* 历史查询与导出公共辅助工具（保留防竞态 AbortController 与表格分页、CSV 导出） */
(() => {
  "use strict";

  const querySnapshots = new Map();

  function csvCell(value) {
    const text = String(value ?? "");
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function downloadCSV(rows, columns, name) {
    if (!rows || !rows.length) return;
    const labels = {
      timestamp: "时间",
      wind_speed_mps: "风速(m/s)",
      temperature_c: "温度(°C)",
      solar_radiation_wm2: "太阳辐射(W/m²)",
      pv_power_kw: "光伏(kW)",
      wind_power_kw: "风电(kW)",
      renewable_power_kw: "新能源合计(kW)",
      load_kw: "负荷(kW)",
      net_load_kw: "净负荷(kW)",
      renewable_penetration_pct: "新能源渗透率(%)",
      source: "来源",
      point_id: "点位",
      object_id: "对象",
      run_id: "运行编号",
      horizon: "周期",
      metric: "变量",
      unit: "单位",
      min: "最小值",
      min_time: "最小值时刻",
      max: "最大值",
      max_time: "最大值时刻",
      mean: "平均值",
      count: "有效样本",
      missing: "缺测样本",
      integral: "累计量",
      integral_unit: "累计量单位",
      gaps: "时间缺口",
      duplicates: "重复时刻",
      date: "日期",
      time_zone: "时区",
    };
    const csv = "\uFEFF" + [columns.map((k) => labels[k] || k), ...rows.map((r) => columns.map((k) => r[k]))].map((row) => row.map(csvCell).join(",")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${name}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * 创建防竞态异步查询控制器：发起新请求自动 abort 旧请求，防止慢响应覆盖新选择。
   */
  function beginQuery(scopeKey) {
    const prev = querySnapshots.get(scopeKey);
    prev?.controller?.abort();
    const token = { scopeKey, controller: new AbortController(), rows: [], loading: true, error: null };
    querySnapshots.set(scopeKey, token);
    return token;
  }

  function isCurrentQuery(scopeKey, token) {
    return querySnapshots.get(scopeKey) === token;
  }

  function installPager(tableWrap, tbody, pagerHost, pageSizeDefault = 14) {
    if (!tableWrap || !tbody || !pagerHost) return { refresh() {} };
    let page = 0;
    pagerHost.className = "table-pager";
    pagerHost.innerHTML = `<span class="pager-info"></span>
      <button type="button" class="btn" data-pg="prev">‹</button>
      <input type="number" class="ctrl" min="1" value="1" aria-label="页码">
      <button type="button" class="btn" data-pg="next">›</button>
      <button type="button" class="btn" data-pg="last">»</button>`;
    const info = pagerHost.querySelector(".pager-info");
    const prev = pagerHost.querySelector('[data-pg="prev"]');
    const next = pagerHost.querySelector('[data-pg="next"]');
    const last = pagerHost.querySelector('[data-pg="last"]');
    const jump = pagerHost.querySelector("input");

    const draw = () => {
      const rows = [...tbody.children];
      const h = tableWrap.clientHeight || 280;
      const size = Math.max(5, Math.min(24, Math.floor((h - 34) / 31) || pageSizeDefault));
      const pages = Math.max(1, Math.ceil(rows.length / size));
      page = Math.max(0, Math.min(page, pages - 1));
      rows.forEach((tr, i) => {
        tr.hidden = i < page * size || i >= (page + 1) * size;
      });
      info.textContent = rows.length ? `${page * size + 1}–${Math.min(rows.length, (page + 1) * size)} / ${rows.length}` : "0 / 0";
      prev.disabled = page === 0;
      next.disabled = last.disabled = page >= pages - 1;
      jump.value = String(page + 1);
      jump.max = String(pages);
    };

    prev.addEventListener("click", () => { page--; draw(); });
    next.addEventListener("click", () => { page++; draw(); });
    last.addEventListener("click", () => { page = 99999; draw(); });
    jump.addEventListener("change", () => { page = (Number(jump.value) || 1) - 1; draw(); });
    draw();
    return { refresh: () => { page = 0; draw(); } };
  }

  window.ForecastQuery = {
    querySnapshots,
    csvCell,
    downloadCSV,
    beginQuery,
    isCurrentQuery,
    installPager,
  };
})();
