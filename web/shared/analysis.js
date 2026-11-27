/* 纯函数统计分析模块（最值时刻、均值、有效/缺测、时间轴缺口、累计量、逐日汇总、权威弃电核实） */
(() => {
  "use strict";

  const queryTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const metricUnits = {
    wind_speed_mps: "m/s",
    temperature_c: "°C",
    solar_radiation_wm2: "W/m²",
    pv_power_kw: "kW",
    wind_power_kw: "kW",
    renewable_power_kw: "kW",
    load_kw: "kW",
    net_load_kw: "kW",
  };
  const dayFormatters = new Map();

  function queryDay(timestamp, timeZone = queryTimeZone) {
    const date = new Date(timestamp);
    if (!Number.isFinite(date.getTime())) return "";
    if (!dayFormatters.has(timeZone)) {
      dayFormatters.set(timeZone, new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }));
    }
    const parts = Object.fromEntries(dayFormatters.get(timeZone).formatToParts(date).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function fullQueryTime(timestamp) {
    if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return "—";
    return new Date(timestamp).toLocaleString("zh-CN", {
      timeZone: queryTimeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function finiteValue(value) {
    return value == null || value === "" ? null : Number.isFinite(Number(value)) ? Number(value) : null;
  }

  function authoritativeEnergyRow(row) {
    return !["test", "demo", "seed", "sample", "mock", "fixture"].includes(String(row?.source || "").trim().toLowerCase());
  }

  function confirmedCurtailmentRow(row) {
    return Number(row?.curtailment_flag) > 0 || String(row?.curtailment_reason || "").trim() !== "";
  }

  function summarizeSeries(rows, key) {
    const samples = rows.map((row) => ({ value: finiteValue(row[key]), time: row.timestamp || row.timestamp_utc })).filter((r) => r.value !== null);
    const times = rows.map((row) => Date.parse(row.timestamp || row.timestamp_utc));
    const unique = [...new Set(times.filter(Number.isFinite))].sort((a, b) => a - b);
    const duplicates = times.filter(Number.isFinite).length - unique.length;
    const irregular = times.some((t) => !Number.isFinite(t) || t % 900000 !== 0);
    const gaps = unique.reduce((sum, t, i) => sum + (i ? Math.max(0, Math.ceil((t - unique[i - 1]) / 900000) - 1) : 0), 0);
    const min = samples.reduce((best, r) => (!best || r.value < best.value ? r : best), null);
    const max = samples.reduce((best, r) => (!best || r.value > best.value ? r : best), null);
    const total = samples.reduce((sum, r) => sum + r.value, 0);
    const integralUnit = key === "solar_radiation_wm2" ? "kWh/m²" : metricUnits[key] === "kW" ? "kWh" : null;
    return {
      count: samples.length,
      missing: rows.length - samples.length,
      duplicates,
      irregular,
      gaps,
      min,
      max,
      mean: samples.length ? total / samples.length : null,
      integral: integralUnit && samples.length && !duplicates && !irregular ? (total * 0.25) / (key === "solar_radiation_wm2" ? 1000 : 1) : null,
      integralUnit,
    };
  }

  function buildDailySummary(rows, specs) {
    const groups = new Map();
    for (const row of rows) {
      const day = queryDay(row.timestamp || row.timestamp_utc);
      if (!day) continue;
      if (!groups.has(day)) groups.set(day, []);
      groups.get(day).push(row);
    }
    return [...groups].flatMap(([date, items]) =>
      specs.map((spec) => {
        const s = summarizeSeries(items, spec.key);
        return {
          date,
          key: spec.key,
          metric: spec.label,
          unit: metricUnits[spec.key] || spec.unit || "",
          min: s.min?.value ?? null,
          max: s.max?.value ?? null,
          mean: s.mean,
          count: s.count,
          missing: s.missing,
          integral: s.integral,
          integral_unit: s.integralUnit || "",
          gaps: s.gaps,
          duplicates: s.duplicates,
        };
      })
    );
  }

  window.ForecastAnalysis = {
    queryTimeZone,
    metricUnits,
    queryDay,
    fullQueryTime,
    finiteValue,
    authoritativeEnergyRow,
    confirmedCurtailmentRow,
    summarizeSeries,
    buildDailySummary,
  };
})();
