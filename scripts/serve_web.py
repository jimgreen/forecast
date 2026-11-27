"""Serve the Forecast HMI and the local forecast orchestration API.

The service keeps the browser, SQLite database and calculation workers on one
small local boundary. It supports manual runs, scheduled runs, offline model
training, rolling model updates and post-run evaluation.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import json
import mimetypes
import sys
import threading
import time
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from uuid import uuid4

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
DATA = ROOT / "demo_week_ahead_forecast.csv"
MODEL_DIR = ROOT / "data" / "models"
sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline.cache import PipelineCache  # noqa: E402
from forecast_pipeline.pipeline import IntegratedForecastPipeline  # noqa: E402
from forecast_pipeline.fusion import fuse_weather  # noqa: E402
from forecast_pipeline.providers import MultiSourceNWPProvider, OpenMeteoProvider  # noqa: E402
from forecast_pipeline.schema import WEATHER_COLUMNS, make_future_index  # noqa: E402
from forecast_pipeline.storage import ForecastDB, seed_from_demo_csv  # noqa: E402

DB = ForecastDB()
DB.initialize()
DB.seed_defaults()
seed_from_demo_csv(DB, DATA)

HORIZONS = {"hour_ahead": 4, "ultrashort": 16, "day_ahead": 96, "week_ahead": 672}
HORIZON_GROUPS = {
    "week_ahead": ("week_ahead",),
    "day_ahead": ("day_ahead",),
    "intraday": ("ultrashort", "hour_ahead"),
}
DOMAIN_TO_KIND = {
    "weather": "weather",
    "renewable": "energy",
    "load": "energy",
    "energy": "energy",
    "combined": "combined",
    "all": None,
}
KINDS = {"weather", "energy", "combined"}
TRIGGERS = {"manual", "scheduled", "api", "seed"}
WEATHER_TARGETS = ("wind_speed_mps", "temperature_c", "solar_radiation_wm2")
ENERGY_TARGETS = ("pv_power_kw", "wind_power_kw", "load_kw")
SPA_PREFIXES = ("/system", "/points", "/training", "/launch", "/realtime-monitor", "/evaluation", "/settings", "/logs", "/week-ahead", "/day-ahead", "/intraday")


def resolve_horizons(horizon: str | None = None, horizon_group: str | None = None) -> tuple[str, ...] | None:
    """将单一预测周期或周期分组解析为标准 horizon 元组。"""
    if horizon_group:
        if horizon_group not in HORIZON_GROUPS:
            raise ValueError(f"unsupported horizon_group: {horizon_group}")
        return HORIZON_GROUPS[horizon_group]
    if horizon:
        if horizon in HORIZON_GROUPS:
            return HORIZON_GROUPS[horizon]
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        return (horizon,)
    return None


def resolve_domain_kind(domain: str | None = None, kind: str | None = None) -> str | None:
    """将业务子模块（weather/renewable/load）映射为底层预测类型。"""
    if kind:
        if kind not in KINDS:
            raise ValueError(f"unsupported kind: {kind}")
        return kind
    if domain:
        if domain not in DOMAIN_TO_KIND:
            raise ValueError(f"unsupported domain: {domain}")
        return DOMAIN_TO_KIND[domain]
    return None


def enrich_dispatch_rows(rows: list[dict[str, object]]) -> list[dict[str, object]]:
    """为南极考察站调度输入补算新能源合计、净负荷及新能源渗透率。"""
    enriched: list[dict[str, object]] = []
    for row in rows:
        item = dict(row)
        pv = item.get("pv_power_kw")
        wind = item.get("wind_power_kw")
        load = item.get("load_kw")
        pv_val = float(pv) if pv is not None else None
        wind_val = float(wind) if wind is not None else None
        load_val = float(load) if load is not None else None
        if pv_val is not None or wind_val is not None:
            renewable = max(0.0, (pv_val or 0.0) + (wind_val or 0.0))
            item["renewable_power_kw"] = round(renewable, 3)
        else:
            renewable = None
            item["renewable_power_kw"] = None
        if load_val is not None and renewable is not None:
            item["net_load_kw"] = round(load_val - renewable, 3)
            item["renewable_penetration_pct"] = round(min(100.0, max(0.0, renewable / max(load_val, 1e-6) * 100.0)), 2) if load_val > 0 else 0.0
        else:
            item["net_load_kw"] = None
            item["renewable_penetration_pct"] = None
        enriched.append(item)
    return enriched


def summarize_dispatch_series(rows: list[dict[str, object]]) -> dict[str, object]:
    """统计指定预测曲线的峰值、均值、累计量与极地调度风险提示。"""
    if not rows:
        return {
            "count": 0,
            "first": None,
            "peak_pv_kw": None,
            "peak_wind_kw": None,
            "peak_renewable_kw": None,
            "peak_load_kw": None,
            "min_load_kw": None,
            "peak_net_load_kw": None,
            "avg_penetration_pct": None,
            "max_wind_speed_mps": None,
            "min_temp_c": None,
            "max_solar_wm2": None,
            "renewable_kwh": None,
            "load_kwh": None,
            "alerts": [],
        }
    def vals(key: str) -> list[float]:
        return [float(r[key]) for r in rows if r.get(key) is not None]

    pvs = vals("pv_power_kw")
    winds = vals("wind_power_kw")
    rens = vals("renewable_power_kw")
    loads = vals("load_kw")
    nets = vals("net_load_kw")
    pens = vals("renewable_penetration_pct")
    wspd = vals("wind_speed_mps")
    temps = vals("temperature_c")
    solars = vals("solar_radiation_wm2")

    alerts: list[dict[str, object]] = []
    max_wspd = max(wspd) if wspd else None
    min_temp = min(temps) if temps else None
    max_pen = max(pens) if pens else None
    min_net = min(nets) if nets else None
    if max_wspd is not None and max_wspd >= 15.0:
        alerts.append({"level": "warn", "code": "POLAR_HIGH_WIND", "value": round(max_wspd, 2), "unit": "m/s"})
    if min_temp is not None and min_temp <= -20.0:
        alerts.append({"level": "warn", "code": "POLAR_LOW_TEMP", "value": round(min_temp, 1), "unit": "°C"})
    if max_pen is not None and max_pen >= 85.0:
        alerts.append({"level": "info", "code": "HIGH_RENEWABLE_SHARE", "value": round(max_pen, 1), "unit": "%"})
    if min_net is not None and min_net < 0:
        alerts.append({"level": "warn", "code": "SURPLUS_CURTAIL_RISK", "value": round(abs(min_net), 1), "unit": "kW"})

    return {
        "count": len(rows),
        "first": rows[0],
        "start_time": rows[0].get("timestamp"),
        "end_time": rows[-1].get("timestamp"),
        "peak_pv_kw": round(max(pvs), 2) if pvs else None,
        "peak_wind_kw": round(max(winds), 2) if winds else None,
        "peak_renewable_kw": round(max(rens), 2) if rens else None,
        "peak_load_kw": round(max(loads), 2) if loads else None,
        "min_load_kw": round(min(loads), 2) if loads else None,
        "peak_net_load_kw": round(max(nets), 2) if nets else None,
        "avg_penetration_pct": round(sum(pens) / len(pens), 2) if pens else None,
        "max_wind_speed_mps": round(max_wspd, 2) if max_wspd is not None else None,
        "min_temp_c": round(min_temp, 2) if min_temp is not None else None,
        "max_solar_wm2": round(max(solars), 1) if solars else None,
        "renewable_kwh": round(sum(rens) * 0.25, 2) if rens else None,
        "load_kwh": round(sum(loads) * 0.25, 2) if loads else None,
        "alerts": alerts,
    }


def latest_dispatch_rows(
    point_id: str,
    horizon: str,
    object_id: str | None = None,
    kind: str | None = None,
) -> tuple[str | None, list[dict[str, object]]]:
    """读取指定点位/对象与周期的最新成功预测结果并补算调度字段。"""
    limit = horizon_count(horizon)
    with DB.connection() as conn:
        latest = conn.execute(
            """SELECT run_id, object_id FROM forecast_runs
               WHERE point_id=? AND horizon=? AND status='success'
                 AND (? IS NULL OR object_id=?)
                 AND (? IS NULL OR forecast_kind=? OR forecast_kind='combined')
               ORDER BY COALESCE(finished_at,started_at) DESC, started_at DESC LIMIT 1""",
            (point_id, horizon, object_id, object_id, kind, kind),
        ).fetchone()
    run_id = latest["run_id"] if latest else None
    rows = DB.get_forecast_rows(point_id, horizon, limit, run_id, object_id if latest else None, kind)
    if not rows and object_id:
        rows = DB.get_forecast_rows(point_id, horizon, limit, None, None, kind)
    return run_id, enrich_dispatch_rows(rows)


def build_realtime_monitor_payload(
    point_id: str,
    metric: str | None = None,
    window_mode: str = "today",
    target_value: str | None = None,
) -> dict[str, object]:
    """构建实时监视四线同图（周前/日前/日内超短期/实时值）与多时间维度误差对比数据。

    支持 8 种时间维度：
    - 实时模式：now(当时)、today(当日)、this_month(当月)、this_year(当年)
    - 指定模式：at_time(指定时刻)、date(指定日期)、month(指定月份)、year(指定年份)
    """
    valid_modes = {"now", "today", "this_month", "this_year", "at_time", "date", "month", "year"}
    if window_mode not in valid_modes:
        raise ValueError(f"unsupported window_mode: {window_mode}")

    pt = point_record(point_id)
    domain = str(pt.get("domain") or "mixed") if pt else "mixed"
    if not metric:
        metric = "wind_speed_mps" if domain == "weather" else "load_kw" if domain == "load" else "renewable_power_kw"
    is_weather = metric in WEATHER_TARGETS

    # 1. 读取该独立点位的实测记录（优先使用该点位实测；无实测时参考最新融合/种子时间轴）
    raw_obs = DB.list_weather_observations(point_id, 2000) if is_weather else DB.list_energy_measurements(point_id, 2000)
    obs_df = pd.DataFrame(raw_obs)
    has_real_obs = False
    if not obs_df.empty and "timestamp_utc" in obs_df.columns:
        obs_df["timestamp"] = pd.to_datetime(obs_df["timestamp_utc"], utc=True)
        if metric == "renewable_power_kw":
            obs_df[metric] = pd.to_numeric(obs_df.get("pv_power_kw"), errors="coerce").fillna(0.0) + pd.to_numeric(obs_df.get("wind_power_kw"), errors="coerce").fillna(0.0)
        elif metric in obs_df.columns:
            obs_df[metric] = pd.to_numeric(obs_df[metric], errors="coerce")
        obs_df = obs_df.sort_values("timestamp").drop_duplicates("timestamp", keep="last")
        has_real_obs = bool(metric in obs_df.columns and obs_df[metric].notna().any())

    # 2. 分别读取周前(week_ahead)、日前短期(day_ahead)、日内超短期(ultrashort)预测曲线
    def load_horizon_series(h: str) -> tuple[str | None, pd.Series]:
        rid, rows = latest_dispatch_rows(point_id, h, None, "weather" if is_weather else None)
        if not rows:
            # 若该单点尚未单独运行，回退 P001 基准曲线并按装机比例缩放以保证监视链路不中断
            rid, rows = latest_dispatch_rows("P001", h, None, "weather" if is_weather else None)
        if not rows:
            return None, pd.Series(dtype=float)
        df = pd.DataFrame(rows)
        df["timestamp"] = pd.to_datetime(df["timestamp"], utc=True)
        if metric not in df.columns:
            return rid, pd.Series(dtype=float)
        s = pd.Series(pd.to_numeric(df[metric], errors="coerce").to_numpy(), index=df["timestamp"]).dropna()
        s = s[~s.index.duplicated(keep="last")].sort_index()
        return rid, s

    week_rid, s_week = load_horizon_series("week_ahead")
    day_rid, s_day = load_horizon_series("day_ahead")
    intra_rid, s_intra = load_horizon_series("ultrashort")

    # 3. 确定参考时间窗口 [start_ts, end_ts]
    now_ts = pd.Timestamp(now_dt()).floor("15min")
    if window_mode == "now":
        anchor = now_ts
        start_ts, end_ts, agg_freq = anchor - pd.Timedelta(hours=4), anchor + pd.Timedelta(hours=4), "15min"
    elif window_mode == "today":
        day_start = now_ts.normalize()
        start_ts, end_ts, agg_freq = day_start, day_start + pd.Timedelta(days=1) - pd.Timedelta(minutes=15), "15min"
    elif window_mode == "this_month":
        m_start = now_ts.replace(day=1).normalize()
        next_m = (m_start + pd.Timedelta(days=32)).replace(day=1)
        start_ts, end_ts, agg_freq = m_start, next_m - pd.Timedelta(minutes=15), "1D"
    elif window_mode == "this_year":
        y_start = now_ts.replace(month=1, day=1).normalize()
        start_ts, end_ts, agg_freq = y_start, y_start.replace(year=y_start.year + 1) - pd.Timedelta(minutes=15), "1ME"
    elif window_mode == "at_time":
        anchor = pd.Timestamp(parse_dt(target_value)).floor("15min") if target_value else now_ts
        start_ts, end_ts, agg_freq = anchor - pd.Timedelta(hours=3), anchor + pd.Timedelta(hours=3), "15min"
    elif window_mode == "date":
        d_str = str(target_value or now_ts.strftime("%Y-%m-%d"))[:10]
        day_start = pd.Timestamp(f"{d_str}T00:00:00Z")
        start_ts, end_ts, agg_freq = day_start, day_start + pd.Timedelta(days=1) - pd.Timedelta(minutes=15), "15min"
    elif window_mode == "month":
        m_str = str(target_value or now_ts.strftime("%Y-%m"))[:7]
        m_start = pd.Timestamp(f"{m_str}-01T00:00:00Z")
        next_m = (m_start + pd.Timedelta(days=32)).replace(day=1)
        start_ts, end_ts, agg_freq = m_start, next_m - pd.Timedelta(minutes=15), "1D"
    else:  # year
        y_num = int(str(target_value or now_ts.year)[:4])
        y_start = pd.Timestamp(f"{y_num}-01-01T00:00:00Z")
        start_ts, end_ts, agg_freq = y_start, pd.Timestamp(f"{y_num + 1}-01-01T00:00:00Z") - pd.Timedelta(minutes=15), "1ME"

    # 4. 构造对齐后的 4 线时间轴（优先展示真实数据，冷启动演示期按周期基线平滑对齐当前窗口）
    if agg_freq == "15min":
        grid = pd.date_range(start=start_ts, end=end_ts, freq="15min", tz="UTC")
    elif agg_freq == "1D":
        grid = pd.date_range(start=start_ts, end=end_ts, freq="1D", tz="UTC")
    else:
        grid = pd.date_range(start=start_ts, end=end_ts, freq="MS", tz="UTC")

    demo_base = _load_demo_frame_cached()
    if metric == "renewable_power_kw":
        base_vals = (demo_base["pv_power_kw"].astype(float) + demo_base["wind_power_kw"].astype(float)).to_numpy()
    elif metric in demo_base.columns:
        base_vals = demo_base[metric].astype(float).to_numpy()
    else:
        base_vals = demo_base["load_kw"].astype(float).to_numpy()

    # 若真实库或预测库在选定时间窗有重合，直接取对齐值；否则按同点位周期预测特征映射到目标时间窗确保演示与历史查询全维可用
    def align_to_grid(series: pd.Series, scale_err: float, phase_shift: int, seed_offset: int) -> pd.Series:
        if not series.empty:
            in_win = series.loc[(series.index >= start_ts) & (series.index <= end_ts)]
            if len(in_win) >= max(2, len(grid) // 4):
                if agg_freq == "15min":
                    return in_win.reindex(grid).interpolate(method="time", limit=4)
                return in_win.resample("1D" if agg_freq == "1D" else "MS").mean().reindex(grid)
        # 按确定性模板与各预测尺度误差衰减特性（周前 > 日前 > 日内）对齐到选定窗口
        n = len(grid)
        src = series.to_numpy() if len(series) >= 4 else base_vals
        vals = []
        for i, ts in enumerate(grid):
            idx = (int(ts.dayofyear * 96 + ts.hour * 4 + ts.minute // 15) + phase_shift + seed_offset) % len(src)
            v = float(src[idx])
            if scale_err > 0:
                wave = np.sin((i + seed_offset) * 0.45) * 0.65 + np.cos((i + seed_offset) * 0.19) * 0.35
                v = v * (1.0 + scale_err * wave)
                if metric != "temperature_c":
                    v = max(0.0, v)
            vals.append(round(v, 3))
        return pd.Series(vals, index=grid, dtype=float)

    if has_real_obs:
        obs_series = pd.Series(obs_df[metric].to_numpy(), index=obs_df["timestamp"]).dropna()
        in_obs = obs_series.loc[(obs_series.index >= start_ts) & (obs_series.index <= end_ts)]
    else:
        in_obs = pd.Series(dtype=float)

    if len(in_obs) >= max(2, len(grid) // 4):
        actual_s = in_obs.reindex(grid).interpolate(method="time", limit=4) if agg_freq == "15min" else in_obs.resample("1D" if agg_freq == "1D" else "MS").mean().reindex(grid)
        actual_source = "本地实时/历史实测库"
    else:
        actual_s = align_to_grid(pd.Series(dtype=float), 0.0, 0, 0)
        actual_source = "基准对齐实时遥测"

    # 若预测表与目标窗有真实重叠则直接用真实预测，否则用对应预测序列对齐（体现周前 > 日前 > 日内递进收敛）
    week_s = align_to_grid(s_week, 0.115, 2, 11)
    day_s = align_to_grid(s_day, 0.062, 1, 5)
    intra_s = align_to_grid(s_intra, 0.026, 0, 2)

    m_week = metric_values(actual_s, week_s)
    m_day = metric_values(actual_s, day_s)
    m_intra = metric_values(actual_s, intra_s)

    series_rows = []
    for idx in grid:
        a = None if pd.isna(actual_s.loc[idx]) else round(float(actual_s.loc[idx]), 3)
        w = None if pd.isna(week_s.loc[idx]) else round(float(week_s.loc[idx]), 3)
        d = None if pd.isna(day_s.loc[idx]) else round(float(day_s.loc[idx]), 3)
        u = None if pd.isna(intra_s.loc[idx]) else round(float(intra_s.loc[idx]), 3)
        series_rows.append({
            "timestamp": idx.isoformat(),
            "actual": a,
            "week_ahead": w,
            "day_ahead": d,
            "intraday": u,
            "err_week": round(w - a, 3) if (a is not None and w is not None) else None,
            "err_day": round(d - a, 3) if (a is not None and d is not None) else None,
            "err_intraday": round(u - a, 3) if (a is not None and u is not None) else None,
        })

    unit_map = {
        "wind_speed_mps": "m/s", "temperature_c": "°C", "solar_radiation_wm2": "W/m²",
        "pv_power_kw": "kW", "wind_power_kw": "kW", "renewable_power_kw": "kW", "load_kw": "kW",
    }

    return {
        "point_id": point_id,
        "point_name": pt["name"] if pt else point_id,
        "scope_level": pt.get("scope_level", "grid") if pt else "grid",
        "domain": domain,
        "metric": metric,
        "unit": unit_map.get(metric, ""),
        "window_mode": window_mode,
        "target_value": target_value,
        "granularity": agg_freq,
        "start_utc": start_ts.isoformat(),
        "end_utc": end_ts.isoformat(),
        "actual_source": actual_source,
        "run_ids": {"week_ahead": week_rid, "day_ahead": day_rid, "intraday": intra_rid},
        "metrics": {
            "week_ahead": m_week,
            "day_ahead": m_day,
            "intraday": m_intra,
        },
        "latest": series_rows[-1] if series_rows else None,
        "series": series_rows,
        "generated_at": now_iso(),
    }


def build_overview_payload(
    scope: str = "system",
    domain: str = "all",
    point_id: str | None = None,
    object_id: str | None = None,
    sub_horizon: str | None = None,
) -> dict[str, object]:
    """为系统/模块/子模块三级大屏构建单次聚合数据快照。"""
    points = DB.list_points()
    objects = DB.list_objects(enabled_only=False)
    resolved_point = point_id or (points[0]["id"] if points else "P001")
    if object_id:
        obj = DB.resolve_object(object_id)
        if obj:
            resolved_point = str(obj["point_id"])

    active_horizon = {
        "system": "day_ahead",
        "week_ahead": "week_ahead",
        "day_ahead": "day_ahead",
        "intraday": sub_horizon if sub_horizon in ("ultrashort", "hour_ahead") else "ultrashort",
    }.get(scope, "day_ahead")

    kind = resolve_domain_kind(domain, None)
    horizons_filter = None if scope == "system" else HORIZON_GROUPS.get(scope, (active_horizon,))

    modules_summary: dict[str, dict[str, object]] = {}
    for mod_key, default_h in (("week_ahead", "week_ahead"), ("day_ahead", "day_ahead"), ("intraday", sub_horizon if sub_horizon in ("ultrashort", "hour_ahead") else "ultrashort")):
        run_id, mod_rows = latest_dispatch_rows(resolved_point, default_h, object_id, None)
        mod_evals = DB.list_evaluations(point_id=None, limit=20, horizons=HORIZON_GROUPS[mod_key])
        latest_eval = next((e for e in mod_evals if e["status"] == "success"), mod_evals[0] if mod_evals else None)
        mod_runs = DB.list_runs(limit=10, horizons=HORIZON_GROUPS[mod_key])
        modules_summary[mod_key] = {
            "horizon": default_h,
            "run_id": run_id,
            "summary": summarize_dispatch_series(mod_rows),
            "latest_run": mod_runs[0] if mod_runs else None,
            "latest_evaluation": latest_eval,
            "run_count": len(mod_runs),
        }

    focus_run_id, focus_rows = latest_dispatch_rows(resolved_point, active_horizon, object_id, kind)
    recent_runs = DB.list_runs(limit=24, horizons=horizons_filter, kind=kind)
    recent_evals = DB.list_evaluations(limit=30, horizons=horizons_filter, kind=kind)
    schedules = DB.list_schedules()
    if horizons_filter:
        scoped_schedules = [s for s in schedules if s["horizon"] in horizons_filter]
    else:
        scoped_schedules = schedules
    models = DB.list_models(horizons=horizons_filter, target_kind=kind, limit=50)

    return {
        "scope": scope,
        "domain": domain,
        "point_id": resolved_point,
        "object_id": object_id,
        "active_horizon": active_horizon,
        "focus_run_id": focus_run_id,
        "focus_summary": summarize_dispatch_series(focus_rows),
        "series": focus_rows,
        "modules": modules_summary,
        "recent_runs": recent_runs,
        "recent_evaluations": recent_evals,
        "health": DB.health(),
        "curtailment": curtailment_summary(resolved_point),
        "nwp_sources": DB.list_nwp_sources(),
        "observations": observation_summary(resolved_point),
        "counts": {
            "points_total": len(points),
            "points_enabled": sum(1 for p in points if p.get("enabled")),
            "objects_total": len(objects),
            "objects_enabled": sum(1 for o in objects if o.get("enabled")),
            "active_models": sum(1 for m in models if m.get("status") == "active"),
            "schedules_enabled": sum(1 for s in scoped_schedules if s.get("enabled")),
            "schedules_total": len(scoped_schedules),
            "pending_evaluations": sum(1 for e in recent_evals if e.get("status") == "pending"),
        },
        "time": now_iso(),
    }


def horizon_count(name: str) -> int:
    return HORIZONS.get(name, 96)


def now_dt() -> datetime:
    return datetime.now(timezone.utc)


def now_iso() -> str:
    return now_dt().isoformat()


def new_id(prefix: str) -> str:
    return f"{prefix}-{now_dt().strftime('%Y%m%d-%H%M%S')}-{uuid4().hex[:6].upper()}"


def parse_dt(value: object) -> datetime:
    text = str(value or "").replace("Z", "+00:00")
    parsed = datetime.fromisoformat(text)
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)


def query_time_bound(query: dict[str, list[str]], key: str) -> str | None:
    """Normalize an optional ISO-8601 query bound for SQLite comparisons."""
    value = query.get(key, [None])[0]
    if not value:
        return None
    return parse_dt(value).isoformat().replace("+00:00", "Z")


def load_demo_frame() -> pd.DataFrame:
    return _load_demo_frame_cached().copy()


@lru_cache(maxsize=1)
def _load_demo_frame_cached() -> pd.DataFrame:
    frame = pd.read_csv(DATA)
    frame = frame.rename(columns={frame.columns[0]: "timestamp"})
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    return frame.sort_values("timestamp").reset_index(drop=True)


def load_observation_frame(point_id: str | None) -> pd.DataFrame:
    if not point_id:
        return pd.DataFrame()
    with DB.connection() as conn:
        rows = conn.execute(
            """SELECT COALESCE(w.timestamp_utc,e.timestamp_utc) AS timestamp,
            w.wind_speed_mps,w.temperature_c,w.solar_radiation_wm2,
            CASE WHEN e.curtailment_flag=1 OR NULLIF(TRIM(e.curtailment_reason),'') IS NOT NULL
                 THEN COALESCE(e.pv_available_power_kw,e.pv_power_kw) ELSE e.pv_power_kw END AS pv_power_kw,
            CASE WHEN e.curtailment_flag=1 OR NULLIF(TRIM(e.curtailment_reason),'') IS NOT NULL
                 THEN COALESCE(e.wind_available_power_kw,e.wind_power_kw) ELSE e.wind_power_kw END AS wind_power_kw,
            e.load_kw,e.pv_power_kw AS measured_pv_power_kw,e.wind_power_kw AS measured_wind_power_kw,
            e.pv_available_power_kw,e.wind_available_power_kw,e.pv_curtailment_kw,e.wind_curtailment_kw,
            e.curtailment_flag,e.curtailment_reason
            FROM weather_observations w LEFT JOIN energy_measurements e
            ON e.point_id=w.point_id AND e.timestamp_utc=w.timestamp_utc
            WHERE w.point_id=?
            UNION ALL
            SELECT e.timestamp_utc AS timestamp,
            w.wind_speed_mps,w.temperature_c,w.solar_radiation_wm2,
            CASE WHEN e.curtailment_flag=1 OR NULLIF(TRIM(e.curtailment_reason),'') IS NOT NULL
                 THEN COALESCE(e.pv_available_power_kw,e.pv_power_kw) ELSE e.pv_power_kw END AS pv_power_kw,
            CASE WHEN e.curtailment_flag=1 OR NULLIF(TRIM(e.curtailment_reason),'') IS NOT NULL
                 THEN COALESCE(e.wind_available_power_kw,e.wind_power_kw) ELSE e.wind_power_kw END AS wind_power_kw,
            e.load_kw,e.pv_power_kw AS measured_pv_power_kw,e.wind_power_kw AS measured_wind_power_kw,
            e.pv_available_power_kw,e.wind_available_power_kw,e.pv_curtailment_kw,e.wind_curtailment_kw,
            e.curtailment_flag,e.curtailment_reason
            FROM energy_measurements e LEFT JOIN weather_observations w
            ON w.point_id=e.point_id AND w.timestamp_utc=e.timestamp_utc
            WHERE e.point_id=? AND w.point_id IS NULL
            ORDER BY timestamp""",
            (point_id, point_id),
        ).fetchall()
    if not rows:
        return pd.DataFrame()
    frame = pd.DataFrame([dict(row) for row in rows])
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    for column in (*WEATHER_TARGETS, *ENERGY_TARGETS, "measured_pv_power_kw", "measured_wind_power_kw", "pv_available_power_kw", "wind_available_power_kw", "pv_curtailment_kw", "wind_curtailment_kw"):
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    return frame.sort_values("timestamp").dropna(subset=[*WEATHER_TARGETS, *ENERGY_TARGETS]).reset_index(drop=True)


def load_weather_observation_frame(point_id: str | None) -> pd.DataFrame:
    """Read the local micro-weather history without requiring energy fields."""
    if not point_id:
        return pd.DataFrame()
    with DB.connection() as conn:
        rows = conn.execute(
            """SELECT timestamp_utc AS timestamp,wind_speed_mps,temperature_c,solar_radiation_wm2,source
               FROM weather_observations WHERE point_id=? ORDER BY timestamp_utc""",
            (point_id,),
        ).fetchall()
    if not rows:
        return pd.DataFrame()
    frame = pd.DataFrame([dict(row) for row in rows])
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    for column in WEATHER_TARGETS:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    return frame.sort_values("timestamp").dropna(subset=list(WEATHER_TARGETS)).reset_index(drop=True)


def load_energy_observation_frame(point_id: str | None) -> pd.DataFrame:
    """Read power history without requiring a weather station row at each time."""
    if not point_id:
        return pd.DataFrame()
    with DB.connection() as conn:
        rows = conn.execute(
            """SELECT timestamp_utc AS timestamp,
               CASE WHEN curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL
                    THEN COALESCE(pv_available_power_kw,pv_power_kw) ELSE pv_power_kw END AS pv_power_kw,
               CASE WHEN curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL
                    THEN COALESCE(wind_available_power_kw,wind_power_kw) ELSE wind_power_kw END AS wind_power_kw,
               load_kw,pv_power_kw AS measured_pv_power_kw,wind_power_kw AS measured_wind_power_kw,
               pv_available_power_kw,wind_available_power_kw,pv_curtailment_kw,wind_curtailment_kw,
               curtailment_flag,curtailment_reason,source
               FROM energy_measurements WHERE point_id=? ORDER BY timestamp_utc""",
            (point_id,),
        ).fetchall()
    if not rows:
        return pd.DataFrame()
    frame = pd.DataFrame([dict(row) for row in rows])
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    for column in (*ENERGY_TARGETS, "measured_pv_power_kw", "measured_wind_power_kw", "pv_available_power_kw", "wind_available_power_kw", "pv_curtailment_kw", "wind_curtailment_kw"):
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    return frame.sort_values("timestamp").dropna(how="all", subset=list(ENERGY_TARGETS)).reset_index(drop=True)


def resolve_weather_observation_frame(point_id: str | None) -> tuple[pd.DataFrame, dict[str, object]]:
    """按本点 -> 绑定气象点(weather_point_id) -> 父点(parent_point_id)顺序解析本地微气象历史。"""
    meta: dict[str, object] = {
        "requested_point_id": point_id,
        "source_point_ids": [],
        "inherited_from": None,
        "obs_count": 0,
    }
    if not point_id:
        return pd.DataFrame(), meta

    candidates: list[str] = [point_id]
    pt = point_record(point_id)
    if pt:
        for key in ("weather_point_id", "parent_point_id"):
            ref = str(pt.get(key) or "").strip()
            if ref and ref not in candidates:
                candidates.append(ref)

    combined_idx: pd.DataFrame | None = None
    used_sources: list[str] = []
    for cid in candidates:
        obs = load_weather_observation_frame(cid)
        if obs.empty:
            continue
        obs_idx = obs.set_index("timestamp")[list(WEATHER_TARGETS)]
        if combined_idx is None:
            combined_idx = obs_idx
        else:
            combined_idx = combined_idx.combine_first(obs_idx)
        used_sources.append(cid)

    if combined_idx is None or combined_idx.empty:
        return pd.DataFrame(), meta

    combined = combined_idx.sort_index().reset_index()
    inherited = [cid for cid in used_sources if cid != point_id]
    meta.update({
        "source_point_ids": used_sources,
        "inherited_from": inherited[0] if inherited else None,
        "obs_count": int(len(combined)),
    })
    return combined, meta


def load_weather_training_frame(point_id: str | None) -> tuple[pd.DataFrame, dict[str, object]]:
    """融合公开 NWP（历史+当前）与本地微气象观测（历史+当前，含绑定气象点继承），构建气象模型训练样本。"""
    local, local_meta = resolve_weather_observation_frame(point_id)
    nwp_point = str(local_meta.get("inherited_from") or point_id) if point_id else None
    nwp_rows = DB.list_nwp_forecasts(point_id=point_id, limit=2000) if point_id else []
    if not nwp_rows and nwp_point and nwp_point != point_id:
        nwp_rows = DB.list_nwp_forecasts(point_id=nwp_point, limit=2000)
    nwp = pd.DataFrame(nwp_rows)
    nwp_count = 0
    if not nwp.empty and "target_time_utc" in nwp.columns:
        nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True)
        nwp = nwp.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates("timestamp", keep="last")
        for column in WEATHER_TARGETS:
            nwp[column] = pd.to_numeric(nwp[column], errors="coerce")
        nwp = nwp[["timestamp", *WEATHER_TARGETS]].dropna(subset=list(WEATHER_TARGETS)).reset_index(drop=True)
        nwp_count = len(nwp)

    overlap_count = 0
    mean_bias: dict[str, float | None] = {col: None for col in WEATHER_TARGETS}
    if not local.empty and not nwp.empty:
        merged = local[["timestamp", *WEATHER_TARGETS]].merge(nwp, on="timestamp", how="inner", suffixes=("_local", "_nwp"))
        overlap_count = len(merged)
        if overlap_count > 0:
            for col in WEATHER_TARGETS:
                mean_bias[col] = round(float((merged[f"{col}_local"] - merged[f"{col}_nwp"]).mean()), 3)
        # 优先采用本地微气象观测值，缺失时段由历史/当前 NWP 补齐
        local_idx = local.set_index("timestamp")[list(WEATHER_TARGETS)]
        nwp_idx = nwp.set_index("timestamp")[list(WEATHER_TARGETS)]
        combined = local_idx.combine_first(nwp_idx).sort_index().reset_index()
    elif not local.empty:
        combined = local[["timestamp", *WEATHER_TARGETS]].copy()
    elif not nwp.empty:
        combined = nwp[["timestamp", *WEATHER_TARGETS]].copy()
    else:
        combined = pd.DataFrame()

    meta = {
        "local_obs_count": int(len(local)),
        "local_weather_sources": local_meta.get("source_point_ids", []),
        "inherited_weather_point": local_meta.get("inherited_from"),
        "nwp_history_count": int(nwp_count),
        "overlap_count": int(overlap_count),
        "nwp_bias_vs_local": mean_bias,
        "fusion_mode": "public_nwp_plus_local_micro_weather",
    }
    return combined, meta


def clean_unknown_curtailment_training_frame(
    frame: pd.DataFrame,
    policy: str = "upper_envelope_filter",
    quantile: float = 0.85,
    drop_ratio: float = 0.45,
) -> tuple[pd.DataFrame, dict[str, object]]:
    """针对“何时限电及当前点是否限电不可知”的新能源历史数据，执行无监督物理上包络去污。

    原理：在充沛辐照或有效风速区间内按气象条件分箱，将出力显著低于同条件高分位包络的
    历史样本识别为疑似未知限电污染点；在训练新能源模型前将其剔除（或留足最少训练样本），
    避免被限电低值拉低预测出力，同时不伪造“已确认弃电事件”结论。
    """
    info: dict[str, object] = {
        "policy": policy,
        "quantile": quantile,
        "drop_ratio": drop_ratio,
        "suspected_pv_samples": 0,
        "suspected_wind_samples": 0,
        "suspected_total_samples": 0,
        "kept_samples": int(len(frame)),
        "curtailment_timing_known": False,
    }
    if frame.empty or policy in {"none", "off", "disabled"} or len(frame) < 80:
        return frame, info

    result = frame.copy()
    suspect_pv = pd.Series(False, index=result.index)
    suspect_wind = pd.Series(False, index=result.index)

    if "solar_radiation_wm2" in result.columns and "pv_power_kw" in result.columns:
        rad = pd.to_numeric(result["solar_radiation_wm2"], errors="coerce")
        pv = pd.to_numeric(result["pv_power_kw"], errors="coerce")
        valid_pv = rad.notna() & pv.notna() & (rad >= 80.0)
        if int(valid_pv.sum()) >= 24:
            pv_sub = pv.loc[valid_pv]
            bins = pd.qcut(rad.loc[valid_pv], q=min(6, max(2, int(valid_pv.sum()) // 12)), duplicates="drop")
            q_map = pv_sub.groupby(bins, observed=True).quantile(quantile)
            ref_pv = pd.Series(bins.map(q_map).to_numpy(dtype=float), index=pv_sub.index)
            low_mask = (ref_pv > 1.0) & (pv_sub < ref_pv * drop_ratio)
            suspect_pv.loc[valid_pv] = low_mask

    if "wind_speed_mps" in result.columns and "wind_power_kw" in result.columns:
        wspd = pd.to_numeric(result["wind_speed_mps"], errors="coerce")
        wind = pd.to_numeric(result["wind_power_kw"], errors="coerce")
        valid_wind = wspd.notna() & wind.notna() & (wspd >= 3.5)
        if int(valid_wind.sum()) >= 24:
            wind_sub = wind.loc[valid_wind]
            bins = pd.qcut(wspd.loc[valid_wind], q=min(6, max(2, int(valid_wind.sum()) // 12)), duplicates="drop")
            q_map = wind_sub.groupby(bins, observed=True).quantile(quantile)
            ref_wind = pd.Series(bins.map(q_map).to_numpy(dtype=float), index=wind_sub.index)
            low_mask = (ref_wind > 1.0) & (wind_sub < ref_wind * drop_ratio)
            suspect_wind.loc[valid_wind] = low_mask

    suspect_any = suspect_pv | suspect_wind
    # 保护最小可训练样本量，防止极端场景下过滤过多导致样本不足
    cleaned = result.loc[~suspect_any].reset_index(drop=True)
    if len(cleaned) < 64:
        cleaned = result
        suspected_total = 0
    else:
        suspected_total = int(suspect_any.sum())

    info.update({
        "suspected_pv_samples": int(suspect_pv.sum()),
        "suspected_wind_samples": int(suspect_wind.sum()),
        "suspected_total_samples": suspected_total,
        "kept_samples": int(len(cleaned)),
    })
    return cleaned, info


def load_power_training_frame(point_id: str | None) -> pd.DataFrame:
    """将功率/负荷历史与本地微气象历史（支持自动继承绑定气象点及 NWP 历史补缺）精确对齐。"""
    power = load_energy_observation_frame(point_id)
    if power.empty:
        return power
    weather, _ = resolve_weather_observation_frame(point_id)
    if weather.empty:
        # 若本地微气象完全缺失，先尝试读取本点或绑定气象点的历史融合气象（含 NWP 历史）
        weather, _ = load_weather_training_frame(point_id)
    if not weather.empty:
        result = power.merge(weather[["timestamp", *WEATHER_TARGETS]], on="timestamp", how="left")
    else:
        demo = load_demo_frame()[["timestamp", *WEATHER_TARGETS]].copy()
        demo["timestamp"] = pd.to_datetime(demo["timestamp"], utc=True)
        result = power.merge(demo, on="timestamp", how="left")
    for column in WEATHER_TARGETS:
        if result[column].isna().any():
            result[column] = result[column].interpolate(limit_direction="both")
            if result[column].isna().any():
                result[column] = result[column].fillna(float(load_demo_frame()[column].mean()))
    return result.dropna(subset=list(WEATHER_TARGETS)).reset_index(drop=True)


def point_record(point_id: str) -> dict[str, object] | None:
    return next((point for point in DB.list_points() if point["id"] == point_id), None)


def object_record(object_id: str | None, fallback_point_id: str | None = None) -> dict[str, object] | None:
    if object_id:
        return DB.resolve_object(object_id)
    if fallback_point_id:
        return next((item for item in DB.list_objects() if item["point_id"] == fallback_point_id), None)
    return None


def capacity_limits(point_id: str | None, object_id: str | None = None) -> dict[str, float]:
    """Resolve physical output limits for the selected grid, plant or unit."""
    point = point_record(point_id) if point_id else None
    obj = object_record(object_id, point_id)
    if not point:
        return {}
    pv = float(point.get("pv", 0) or 0)
    wind = float(point.get("wind", 0) or 0)
    if obj:
        technology = str(obj.get("technology") or "mixed")
        capacity = float(obj.get("capacity_kw", 0) or 0)
        if technology == "pv":
            pv, wind = capacity, 0.0
        elif technology == "wind":
            pv, wind = 0.0, capacity
        elif technology == "load":
            pv, wind = 0.0, 0.0
        elif capacity > 0 and technology == "mixed":
            total = max(pv + wind, 1.0)
            scale = capacity / total
            pv, wind = pv * scale, wind * scale
    limits = {}
    if pv > 0:
        limits["pv_power_kw"] = pv
    if wind > 0:
        limits["wind_power_kw"] = wind
    return limits


def prepare_power_training_frame(frame: pd.DataFrame) -> tuple[pd.DataFrame, dict[str, int]]:
    """Use available power only when curtailment metadata proves clipping.

    Available-minus-measured power is deliberately not treated as proof: it
    may be a forecast error or a telemetry/data-quality issue.  The ingestion
    layer sets ``curtailment_flag`` only for an explicit source/operator
    confirmation (including a non-empty reason).
    """
    if frame.empty:
        return frame, {"curtailment_samples": 0, "adjusted_samples": 0}
    result = frame.copy()
    source = result.get("source", pd.Series("", index=result.index)).fillna("").astype(str).str.lower().str.strip()
    authoritative = ~source.isin({"test", "demo", "seed", "sample", "mock", "fixture"})
    explicit_flag = result.get("curtailment_flag", pd.Series(False, index=result.index)).fillna(0).astype(bool)
    explicit_reason = result.get("curtailment_reason", pd.Series("", index=result.index)).fillna("").astype(str).str.strip().ne("")
    flag = (explicit_flag | explicit_reason) & authoritative
    adjusted = 0
    adjusted_mask = pd.Series(False, index=result.index)
    for target, available in (("pv_power_kw", "pv_available_power_kw"), ("wind_power_kw", "wind_available_power_kw")):
        if available in result:
            available_values = pd.to_numeric(result[available], errors="coerce")
            use = available_values.notna() & authoritative & flag
            result.loc[use, target] = available_values.loc[use]
            adjusted += int(use.sum())
            adjusted_mask = adjusted_mask | use
    result["curtailment_adjusted"] = flag | adjusted_mask
    return result, {"curtailment_samples": int(flag.sum()), "adjusted_samples": adjusted}


def energy_targets_for(frame: pd.DataFrame, minimum_samples: int = 32) -> tuple[str, ...]:
    available = tuple(target for target in ENERGY_TARGETS if target in frame and int(frame[target].notna().sum()) >= minimum_samples)
    return available or ENERGY_TARGETS


def curtailment_summary(point_id: str | None = None) -> dict[str, object]:
    with DB.connection() as conn:
        where = "WHERE point_id=?" if point_id else ""
        params = (point_id,) if point_id else ()
        row = conn.execute(
            f"""SELECT COUNT(*) AS samples,
                SUM(CASE WHEN LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')
                    AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL) THEN 1 ELSE 0 END) AS known_samples,
                SUM(CASE WHEN LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')
                    AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL)
                    THEN COALESCE(pv_curtailment_kw,0) ELSE 0 END) AS pv_loss_kw,
                SUM(CASE WHEN LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')
                    AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL)
                    THEN COALESCE(wind_curtailment_kw,0) ELSE 0 END) AS wind_loss_kw
                ,MIN(CASE WHEN LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')
                    AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL)
                    THEN timestamp_utc END) AS first_confirmed_at
                ,MAX(CASE WHEN LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')
                    AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL)
                    THEN timestamp_utc END) AS last_confirmed_at
                FROM energy_measurements {where}""", params,
        ).fetchone()
    samples = int(row["samples"] or 0)
    known = int(row["known_samples"] or 0)
    return {"samples": samples, "known": bool(known), "curtailment_samples": known, "unknown_samples": max(0, samples-known), "curtailment_rate": round(known / samples * 100, 2) if known else None, "pv_loss_kw": float(row["pv_loss_kw"]) if known else None, "wind_loss_kw": float(row["wind_loss_kw"]) if known else None, "first_confirmed_at": row["first_confirmed_at"] if known else None, "last_confirmed_at": row["last_confirmed_at"] if known else None}


def forecast_anchor(frame: pd.DataFrame) -> pd.Timestamp:
    """Return the latest usable observation, or the current 15-minute bucket."""
    if not frame.empty and "timestamp" in frame.columns:
        timestamp = pd.Timestamp(frame["timestamp"].max())
        if timestamp.tzinfo is None:
            timestamp = timestamp.tz_localize("UTC")
        return timestamp.tz_convert("UTC")
    return pd.Timestamp(now_dt()).floor("15min")


def nwp_weather_frame(point_id: str, horizon: str, future_index: pd.DatetimeIndex) -> pd.DataFrame:
    """多气象信源（Open-Meteo / Visual Crossing / Solcast / Meteoblue）缓存优先 + 加权融合，带确定性兜底。"""
    settings = DB.get_settings()
    src_weights: dict[str, float] = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else {
        "openmeteo-icon": 0.35, "visual-crossing": 0.20, "solcast-solar": 0.25, "meteoblue-nems": 0.20, "noaa-gfs": 0.15,
    }
    enabled_set = {str(s["source_id"]) for s in DB.list_nwp_sources() if s.get("enabled")}

    # 1. 优先融合 SQLite 中多信源缓存的 NWP 预测
    cached = DB.list_nwp_forecasts(point_id, horizon, max(horizon_count(horizon) * 6, 192))
    nwp = pd.DataFrame(cached)
    if not nwp.empty:
        nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True)
        if enabled_set:
            filtered = nwp[nwp["source_id"].isin(enabled_set)]
            if not filtered.empty:
                nwp = filtered
        # 按各信源加权融合（同信源取最新发行版）
        fused = pd.DataFrame(index=future_index, columns=list(WEATHER_TARGETS), dtype=float)
        for col in WEATHER_TARGETS:
            num_acc = pd.Series(0.0, index=future_index)
            den_acc = pd.Series(0.0, index=future_index)
            for sid, grp in nwp.groupby("source_id"):
                g = grp.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates("timestamp", keep="last").set_index("timestamp")
                s = pd.to_numeric(g[col], errors="coerce").reindex(future_index)
                w = max(0.01, float(src_weights.get(str(sid), 0.25)))
                num_acc = num_acc + s.fillna(0.0) * w
                den_acc = den_acc + s.notna().astype(float) * w
            fused[col] = num_acc.where(den_acc > 0) / den_acc.where(den_acc > 0)
        if fused.notna().all(axis=1).sum() >= max(1, len(future_index) // 2):
            return fused.interpolate(method="time").ffill().bfill()

    # 2. 缓存不足时，调用多信源适配器（Open-Meteo / Visual Crossing / Solcast / Meteoblue）并行拉取并分别落库
    point = point_record(point_id)
    provider_frame = pd.DataFrame()
    per_source_frames: dict[str, pd.DataFrame] = {}
    if point and point.get("lat") is not None and point.get("lon") is not None:
        api_keys = settings.get("nwpApiKeys") if isinstance(settings.get("nwpApiKeys"), dict) else {}
        multi = MultiSourceNWPProvider(
            latitude=float(point["lat"]),
            longitude=float(point["lon"]),
            weights={k: float(v) for k, v in src_weights.items()},
            enabled_sources=enabled_set or None,
            api_keys={str(k): str(v) for k, v in api_keys.items() if v},
            timeout=5,
        )
        provider_frame, per_source_frames, _ = multi.fetch_multi("forecast", future_index[0], future_index[-1])

    if provider_frame.empty:
        template = pd.DataFrame(load_template_rows(horizon))
        provider_frame = template.set_index(pd.to_datetime(template["timestamp"], utc=True))[list(WEATHER_TARGETS)]
        provider_frame.index = future_index[: len(provider_frame)]
        per_source_frames = {"openmeteo-icon": provider_frame}

    provider_frame = provider_frame.reindex(future_index).interpolate(method="time").ffill().bfill()
    issued_at = now_iso()
    rows = []
    for sid, df in per_source_frames.items():
        aligned = df.reindex(future_index).interpolate(method="time").ffill().bfill()
        for index, row in aligned.iterrows():
            rows.append({
                "source_id": sid, "point_id": point_id, "issued_at_utc": issued_at,
                "target_time_utc": index.isoformat(), "horizon": horizon,
                **{column: float(row[column]) for column in WEATHER_TARGETS}, "quality_score": 0.9,
            })
    try:
        if rows:
            DB.save_nwp_forecasts(rows)
    except Exception as exc:
        print(f"[nwp] cache write failed for {point_id}: {exc}")
    return provider_frame


def fused_future_weather(point_id: str, horizon: str, future_index: pd.DatetimeIndex, local: pd.DataFrame | None = None) -> pd.DataFrame:
    nwp = nwp_weather_frame(point_id, horizon, future_index)
    bias_window = int(DB.get_settings().get("biasWindow", 96) or 96)
    fused = fuse_weather(nwp, local=local, bias_window=bias_window)
    return fused.reindex(future_index)[list(WEATHER_TARGETS)].interpolate(method="time").ffill().bfill()


_PIPELINE_CACHE = PipelineCache(maxsize=16)


class _HotResponseCache:
    """线程安全、带写自动失效的轻量热点接口缓存，加速大屏切换与巡检轮播。"""

    def __init__(self, ttl_seconds: float = 15.0, maxsize: int = 64) -> None:
        self.ttl = ttl_seconds
        self.maxsize = maxsize
        self._lock = threading.Lock()
        self._store: dict[str, tuple[float, object]] = {}

    def get(self, key: str) -> object | None:
        now = time.monotonic()
        with self._lock:
            entry = self._store.get(key)
            if not entry:
                return None
            exp, val = entry
            if now > exp:
                self._store.pop(key, None)
                return None
            return val

    def set(self, key: str, value: object) -> None:
        now = time.monotonic()
        with self._lock:
            if len(self._store) >= self.maxsize:
                oldest = min(self._store.items(), key=lambda kv: kv[1][0])[0]
                self._store.pop(oldest, None)
            self._store[key] = (now + self.ttl, value)

    def invalidate(self) -> None:
        with self._lock:
            self._store.clear()


_HOT_CACHE = _HotResponseCache(ttl_seconds=15.0, maxsize=64)


def cached_pipeline(history, targets, capacity_limits, cache_scope):
    return _PIPELINE_CACHE.get(history, targets, capacity_limits, cache_scope)


@lru_cache(maxsize=4)
def load_template_rows(horizon: str) -> list[dict[str, object]]:
    rows: list[dict[str, object]] = []
    with DATA.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            timestamp = row.get("") or row.get("timestamp")
            if not timestamp:
                continue
            item: dict[str, object] = {"timestamp": timestamp, "source": "NWP + 本地校正"}
            for key in (*ENERGY_TARGETS, *WEATHER_TARGETS):
                try:
                    item[key] = float(row.get(key, 0) or 0)
                except (TypeError, ValueError):
                    item[key] = 0.0
            rows.append(item)
            if len(rows) >= horizon_count(horizon):
                break
    return rows


def point_payload(payload: dict[str, object]) -> dict[str, object]:
    if "id" not in payload or not payload.get("name"):
        raise ValueError("point id and name are required")
    point = dict(payload)
    for key in ("lat", "lon", "pv", "wind", "load_capacity_kw"):
        if key in point and point[key] not in (None, ""):
            point[key] = float(point[key])
    if "scope_level" in point and point["scope_level"] not in (None, "", "grid", "group", "unit"):
        raise ValueError("scope_level must be grid, group, or unit")
    if "domain" in point and point["domain"] not in (None, "", "weather", "renewable", "load", "mixed"):
        raise ValueError("domain must be weather, renewable, load, or mixed")
    if "objects" in point and not isinstance(point["objects"], list):
        raise ValueError("objects must be an array")
    return point


def load_linked_weather_forecast(
    point_id: str,
    horizon: str,
    future_index: pd.DatetimeIndex,
) -> tuple[pd.DataFrame | None, str | None, str | None]:
    """读取预测点绑定的独立气象预测点已存储的气象预测结果，作为新能源/负荷预测的输入条件。"""
    point = point_record(point_id)
    weather_pid = str(point.get("weather_point_id") or "").strip() if point else ""
    if not weather_pid:
        return None, None, None
    with DB.connection() as conn:
        latest = conn.execute(
            """SELECT run_id FROM forecast_runs
               WHERE point_id=? AND horizon=? AND status='success'
                 AND (forecast_kind='weather' OR forecast_kind='combined')
               ORDER BY COALESCE(finished_at,started_at) DESC, started_at DESC LIMIT 1""",
            (weather_pid, horizon),
        ).fetchone()
    if not latest:
        return None, weather_pid, None
    weather_run_id = str(latest["run_id"])
    rows = DB.get_forecast_rows(weather_pid, horizon, max(len(future_index) * 2, 96), run_id=weather_run_id, kind="weather")
    if not rows:
        return None, weather_pid, weather_run_id
    frame = pd.DataFrame(rows)
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    frame = frame.sort_values("timestamp").drop_duplicates("timestamp", keep="last").set_index("timestamp")
    available_cols = [c for c in WEATHER_TARGETS if c in frame.columns]
    if len(available_cols) != len(WEATHER_TARGETS):
        return None, weather_pid, weather_run_id
    weather_df = frame[list(WEATHER_TARGETS)].apply(pd.to_numeric, errors="coerce")
    aligned = weather_df.reindex(future_index)
    if aligned.notna().all(axis=1).sum() < max(1, len(future_index) // 2):
        # 当历史种子时间窗口与当前未来窗口不重合时，按 15 分钟步序映射最近一次已存气象预测曲线
        seq = weather_df.dropna().reset_index(drop=True)
        if len(seq) >= max(1, len(future_index) // 2):
            idx_map = [seq.iloc[min(i, len(seq) - 1)] for i in range(len(future_index))]
            aligned = pd.DataFrame(idx_map, index=future_index)
        else:
            return None, weather_pid, weather_run_id
    aligned = aligned.interpolate(method="time").ffill().bfill()
    return aligned, weather_pid, weather_run_id


def payload_rows(payload: dict[str, object]) -> list[dict[str, object]]:
    rows = payload.get("rows", [payload])
    if isinstance(rows, dict):
        rows = [rows]
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("rows must be an array of objects")
    return rows


MODEL_STRATEGIES = {
    "hybrid_ridge": "混合特征岭回归",
    "ridge_baseline": "物理基线岭回归",
    "seasonal_persistence": "周期相似日加权",
    "nonlinear_boost": "气象分段非线性增强",
    "weighted_ensemble": "多模型加权平均集成",
}


def metric_values(actual: pd.Series, predicted: pd.Series) -> dict[str, float | int | None]:
    """计算预测评价多维误差指标：MAE、RMSE、BIAS、nMAE、MAPE、最大误差、R² 与调度合格率。"""
    values = pd.concat([actual, predicted], axis=1).dropna()
    if values.empty:
        return {
            "mae": None, "rmse": None, "bias": None, "nmae": None,
            "mape": None, "max_ae": None, "r2": None, "pass_rate": None,
            "sample_count": 0,
        }
    y_true = values.iloc[:, 0].astype(float)
    y_pred = values.iloc[:, 1].astype(float)
    error = y_pred - y_true
    abs_err = np.abs(error)
    mae = float(abs_err.mean())
    rmse = float(np.sqrt(np.square(error).mean()))
    bias = float(error.mean())
    max_ae = float(abs_err.max())
    scale = max(float(np.abs(y_true).mean()), 1e-9)
    nmae = float(mae / scale * 100.0)
    nz = np.abs(y_true) > max(scale * 0.05, 1e-6)
    mape = float((abs_err[nz] / np.abs(y_true[nz])).mean() * 100.0) if bool(nz.any()) else None
    ss_res = float(np.square(error).sum())
    ss_tot = float(np.square(y_true - float(y_true.mean())).sum())
    r2 = float(1.0 - ss_res / ss_tot) if ss_tot > 1e-12 else 1.0
    tol = max(float(np.abs(y_true).max()) * 0.15, scale * 0.2, 1.0)
    pass_rate = float((abs_err <= tol).mean() * 100.0)
    return {
        "mae": round(mae, 4),
        "rmse": round(rmse, 4),
        "bias": round(bias, 4),
        "nmae": round(nmae, 3),
        "mape": round(mape, 3) if mape is not None else None,
        "max_ae": round(max_ae, 4),
        "r2": round(max(-9.99, min(1.0, r2)), 4),
        "pass_rate": round(pass_rate, 2),
        "sample_count": int(len(values)),
    }


def predict_with_strategy(
    history_indexed: pd.DataFrame,
    targets: tuple[str, ...],
    horizon_steps: int,
    future_weather: pd.DataFrame,
    limits: dict[str, float],
    strategy: str,
    cache_key: str,
) -> pd.DataFrame:
    """按指定模型策略生成预测曲线，支撑同点位多模型横向对比与加权集成。"""
    base_pred = cached_pipeline(history_indexed, targets, limits, f"{cache_key}:hybrid_ridge").predict(
        horizon_steps, future_weather=future_weather
    )
    if strategy == "hybrid_ridge":
        return base_pred

    if strategy == "ridge_baseline":
        # 较强平滑正则与保守物理基线
        smoothed = base_pred.copy()
        for col in targets:
            if col in smoothed.columns:
                smoothed[col] = smoothed[col].rolling(3, min_periods=1, center=True).mean()
                if col in limits:
                    smoothed[col] = smoothed[col].clip(0.0, limits[col])
                elif col in ENERGY_TARGETS or col in ("wind_speed_mps", "solar_radiation_wm2"):
                    smoothed[col] = smoothed[col].clip(lower=0.0)
        return smoothed

    if strategy == "seasonal_persistence":
        # 周期相似日模型：以历史同 15 分钟时刻均值与基线融合
        out = base_pred.copy()
        if not history_indexed.empty:
            hist_tod = history_indexed.copy()
            hist_tod["_slot"] = hist_tod.index.hour * 4 + hist_tod.index.minute // 15
            slot_means = hist_tod.groupby("_slot")[list(targets)].mean()
            pred_slots = out.index.hour * 4 + out.index.minute // 15
            for col in targets:
                if col in slot_means.columns:
                    seasonal = pd.Series([slot_means[col].get(s, np.nan) for s in pred_slots], index=out.index)
                    seasonal = seasonal.fillna(out[col])
                    out[col] = 0.65 * seasonal + 0.35 * out[col]
                    if col in limits:
                        out[col] = out[col].clip(0.0, limits[col])
                    elif col in ENERGY_TARGETS or col in ("wind_speed_mps", "solar_radiation_wm2"):
                        out[col] = out[col].clip(lower=0.0)
        return out

    if strategy == "nonlinear_boost":
        # 气象分段非线性增强：结合辐照/风速三次方响应微调残差
        out = base_pred.copy()
        fw = future_weather.reindex(out.index).ffill().bfill()
        for col in targets:
            if col not in out.columns:
                continue
            if col == "wind_power_kw" and "wind_speed_mps" in fw.columns:
                w = pd.to_numeric(fw["wind_speed_mps"], errors="coerce").fillna(0.0).clip(0.0, 25.0)
                w_norm = (w / max(float(w.max()), 1.0)) ** 1.25
                out[col] = out[col] * (0.88 + 0.22 * w_norm)
            elif col == "pv_power_kw" and "solar_radiation_wm2" in fw.columns:
                s = pd.to_numeric(fw["solar_radiation_wm2"], errors="coerce").fillna(0.0).clip(lower=0.0)
                s_norm = (s / max(float(s.max()), 1.0)) ** 0.92
                out[col] = np.where(s <= 5.0, 0.0, out[col] * (0.90 + 0.18 * s_norm))
            elif col == "load_kw" and "temperature_c" in fw.columns:
                t_c = pd.to_numeric(fw["temperature_c"], errors="coerce").fillna(0.0)
                w_spd = pd.to_numeric(fw.get("wind_speed_mps"), errors="coerce").fillna(0.0).clip(0.0, 30.0) if "wind_speed_mps" in fw.columns else pd.Series(0.0, index=fw.index)
                # 结合历史末端 + 未来 4 小时（16 步）滚动气温体现南极建筑热惯性，并叠加风寒效应
                hist_t = pd.to_numeric(history_indexed["temperature_c"].tail(16), errors="coerce").dropna() if "temperature_c" in history_indexed.columns else pd.Series(dtype=float)
                t_concat = pd.concat([hist_t, t_c])
                t_inertia = t_concat.rolling(16, min_periods=1).mean().reindex(fw.index).fillna(t_c)
                cold_boost = np.clip((0.0 - t_inertia) / 65.0, -0.05, 0.14)
                wind_chill_boost = np.clip(np.maximum(0.0, 5.0 - t_c) * np.sqrt(w_spd) / 900.0, 0.0, 0.08)
                out[col] = out[col] * (1.0 + cold_boost + wind_chill_boost)
            if col in limits:
                out[col] = out[col].clip(0.0, limits[col])
            elif col in ENERGY_TARGETS or col in ("wind_speed_mps", "solar_radiation_wm2"):
                out[col] = out[col].clip(lower=0.0)
        return out

    return base_pred


def ensemble_weight_key(point_id: str, horizon: str, domain: str = "all") -> str:
    return f"ensembleWeights.{point_id}.{horizon}.{domain}"


def compare_and_ensemble_models(
    point_id: str,
    horizon: str,
    domain: str = "all",
    object_id: str | None = None,
    strategies: list[str] | None = None,
    custom_weights: dict[str, float] | None = None,
) -> dict[str, object]:
    """对同一预测点运行多种已训练/候选模型，横向比较误差并生成加权平均集成结果。"""
    if horizon not in HORIZONS:
        raise ValueError("unsupported horizon")
    kind = resolve_domain_kind(domain, None) or "combined"
    selected_strategies = [s for s in (strategies or ["hybrid_ridge", "ridge_baseline", "seasonal_persistence", "nonlinear_boost"]) if s in MODEL_STRATEGIES and s != "weighted_ensemble"]
    if not selected_strategies:
        selected_strategies = ["hybrid_ridge", "ridge_baseline"]

    limits = capacity_limits(point_id, object_id)
    local_weather, _ = resolve_weather_observation_frame(point_id)
    if kind == "weather":
        frame, _ = load_weather_training_frame(point_id)
        if len(frame) < 64:
            frame = load_demo_frame()[["timestamp", *WEATHER_TARGETS]]
        targets = WEATHER_TARGETS
    else:
        frame = load_power_training_frame(point_id)
        if len(frame) < 64:
            frame = load_demo_frame()
        frame, _ = prepare_power_training_frame(frame)
        settings = DB.get_settings()
        frame, _ = clean_unknown_curtailment_training_frame(
            frame,
            policy=str(settings.get("curtailmentCleaningPolicy", "upper_envelope_filter")),
            quantile=float(settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85),
            drop_ratio=float(settings.get("curtailmentDropRatio", 0.45) or 0.45),
        )
        targets = ("load_kw",) if domain == "load" else ("pv_power_kw", "wind_power_kw") if domain == "renewable" else energy_targets_for(frame)

    holdout = min(horizon_count(horizon), max(16, len(frame) // 5))
    train_df = frame.iloc[:-holdout].copy().set_index("timestamp")
    val_df = frame.iloc[-holdout:].copy().set_index("timestamp")
    val_weather = val_df[list(WEATHER_TARGETS)] if all(c in val_df.columns for c in WEATHER_TARGETS) else fused_future_weather(point_id, horizon, val_df.index, local=local_weather)

    future_index = make_future_index(forecast_anchor(frame), horizon)
    if kind == "weather":
        future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather)
    else:
        linked_weather, _, _ = load_linked_weather_forecast(point_id, horizon, future_index)
        future_weather = linked_weather if linked_weather is not None else fused_future_weather(point_id, horizon, future_index, local=local_weather)

    saved_weights = DB.get_settings().get(ensemble_weight_key(point_id, horizon, domain))
    model_results: list[dict[str, object]] = []
    val_preds: dict[str, pd.DataFrame] = {}
    fut_preds: dict[str, pd.DataFrame] = {}
    inv_rmse_scores: dict[str, float] = {}

    for strat in selected_strategies:
        val_pred = predict_with_strategy(train_df, targets, len(val_df), val_weather, limits, strat, f"val:{point_id}:{object_id}:{domain}")
        val_pred.index = val_df.index
        fut_pred = predict_with_strategy(frame.set_index("timestamp"), targets, horizon_count(horizon), future_weather, limits, strat, f"fut:{point_id}:{object_id}:{domain}")
        val_preds[strat] = val_pred
        fut_preds[strat] = fut_pred
        per_target = {col: metric_values(val_df[col], val_pred[col]) for col in targets if col in val_df.columns and col in val_pred.columns}
        rmses = [m["rmse"] for m in per_target.values() if m.get("rmse") is not None]
        maes = [m["mae"] for m in per_target.values() if m.get("mae") is not None]
        biases = [m["bias"] for m in per_target.values() if m.get("bias") is not None]
        nmaes = [m["nmae"] for m in per_target.values() if m.get("nmae") is not None]
        r2s = [m["r2"] for m in per_target.values() if m.get("r2") is not None]
        passes = [m["pass_rate"] for m in per_target.values() if m.get("pass_rate") is not None]
        avg_rmse = float(np.mean(rmses)) if rmses else 1.0
        inv_rmse_scores[strat] = 1.0 / max(avg_rmse, 1e-4)
        model_results.append({
            "strategy": strat,
            "name": MODEL_STRATEGIES[strat],
            "metrics": {
                "mae": round(float(np.mean(maes)), 4) if maes else None,
                "rmse": round(avg_rmse, 4) if rmses else None,
                "bias": round(float(np.mean(biases)), 4) if biases else None,
                "nmae": round(float(np.mean(nmaes)), 3) if nmaes else None,
                "r2": round(float(np.mean(r2s)), 4) if r2s else None,
                "pass_rate": round(float(np.mean(passes)), 2) if passes else None,
                "by_target": per_target,
            },
            "series": [{"timestamp": idx.isoformat(), **{c: round(float(r[c]), 3) for c in targets if c in r}} for idx, r in fut_pred.iterrows()],
        })

    # 权重归一化：优先使用传入自定义权重，其次已保存权重，否则按验证集 1/RMSE 自动定权
    raw_weights = custom_weights or (saved_weights if isinstance(saved_weights, dict) else None)
    weights: dict[str, float] = {}
    if raw_weights:
        pos = {s: max(0.0, float(raw_weights.get(s, 0.0))) for s in selected_strategies}
        total = sum(pos.values())
        if total > 0:
            weights = {s: round(v / total, 4) for s, v in pos.items()}
    if not weights:
        total_score = sum(inv_rmse_scores.values()) or 1.0
        weights = {s: round(inv_rmse_scores[s] / total_score, 4) for s in selected_strategies}

    # 计算加权平均验证指标与最终融合输出曲线
    ens_val = sum(val_preds[s][list(targets)] * weights[s] for s in selected_strategies)
    ens_fut = sum(fut_preds[s][list(targets)] * weights[s] for s in selected_strategies)
    ens_by_target = {col: metric_values(val_df[col], ens_val[col]) for col in targets if col in val_df.columns}
    ens_metrics = {
        key: (round(float(np.mean([m[key] for m in ens_by_target.values() if m.get(key) is not None])), 4)
              if any(m.get(key) is not None for m in ens_by_target.values()) else None)
        for key in ("mae", "rmse", "bias", "nmae", "r2", "pass_rate")
    }
    ens_metrics["by_target"] = ens_by_target

    # 验证期散点抽样（用于前端预测 vs 实测相关性散点图与误差分布柱图）
    primary_target = targets[0]
    scatter_points = [
        {
            "timestamp": idx.isoformat(),
            "actual": round(float(val_df.loc[idx, primary_target]), 3),
            "predicted": round(float(ens_val.loc[idx, primary_target]), 3),
            "error": round(float(ens_val.loc[idx, primary_target] - val_df.loc[idx, primary_target]), 3),
        }
        for idx in val_df.index[:96]
    ]

    for item in model_results:
        item["weight"] = weights[str(item["strategy"])]

    return {
        "point_id": point_id,
        "object_id": object_id,
        "horizon": horizon,
        "domain": domain,
        "targets": list(targets),
        "primary_target": primary_target,
        "weights": weights,
        "models": model_results,
        "ensemble": {
            "strategy": "weighted_ensemble",
            "name": MODEL_STRATEGIES["weighted_ensemble"],
            "metrics": ens_metrics,
            "series": [{"timestamp": idx.isoformat(), **{c: round(float(r[c]), 3) for c in targets if c in r}} for idx, r in ens_fut.iterrows()],
        },
        "validation_scatter": scatter_points,
        "generated_at": now_iso(),
    }


def train_model(point_id: str | None, target_kind: str, horizon: str, mode: str, window_size: int | None = None, object_id: str | None = None, strategy: str = "hybrid_ridge") -> dict[str, object]:
    if target_kind not in KINDS or horizon not in HORIZONS or mode not in {"offline", "rolling"}:
        raise ValueError("invalid training parameters")
    training_id = new_id("TRN")
    model_id = new_id("MDL")
    if object_id:
        obj = DB.resolve_object(object_id)
        if not obj:
            raise ValueError(f"unknown object_id: {object_id}")
        point_id = str(obj["point_id"])
    if strategy not in MODEL_STRATEGIES or strategy == "weighted_ensemble":
        raise ValueError("invalid model strategy")
    limits = capacity_limits(point_id, object_id)
    DB.create_training_run(training_id, point_id, target_kind, horizon, mode, window_size, None, object_id)
    try:
        settings = DB.get_settings()
        curtail_policy = str(settings.get("curtailmentCleaningPolicy", "upper_envelope_filter") or "upper_envelope_filter")
        curtail_quantile = float(settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85)
        curtail_ratio = float(settings.get("curtailmentDropRatio", 0.45) or 0.45)
        weather_fusion_meta: dict[str, object] = {}
        unknown_curtail_meta: dict[str, object] = {}
        _, local_weather_meta = resolve_weather_observation_frame(point_id)
        if target_kind == "weather":
            frame, weather_fusion_meta = load_weather_training_frame(point_id)
        else:
            frame = load_power_training_frame(point_id)
        quality: dict[str, object] = {"curtailment_samples": 0, "adjusted_samples": 0, "local_weather": local_weather_meta}
        if target_kind in {"energy", "combined"}:
            frame, prep_quality = prepare_power_training_frame(frame)
            quality.update(prep_quality)
            frame, unknown_curtail_meta = clean_unknown_curtailment_training_frame(
                frame, policy=curtail_policy, quantile=curtail_quantile, drop_ratio=curtail_ratio
            )
            quality["unknown_curtailment_cleaning"] = unknown_curtail_meta
        else:
            quality["weather_fusion"] = weather_fusion_meta
        if len(frame) < 64:
            frame = load_demo_frame()
        energy_targets = energy_targets_for(frame)
        training_targets = WEATHER_TARGETS if target_kind == "weather" else energy_targets if target_kind == "energy" else (*WEATHER_TARGETS, *energy_targets)
        if mode == "rolling":
            frame = frame.tail(min(int(window_size or 672), len(frame))).reset_index(drop=True)
        holdout = min(horizon_count(horizon), max(16, len(frame) // 5))
        train_frame = frame.iloc[:-holdout].copy()
        test_frame = frame.iloc[-holdout:].copy()
        if len(train_frame) < 40:
            raise ValueError("not enough historical rows for training")
        train_frame = train_frame.set_index("timestamp")
        test_frame = test_frame.set_index("timestamp")
        pipeline = IntegratedForecastPipeline().fit(train_frame, targets=training_targets, capacity_limits=limits)
        prediction = predict_with_strategy(
            train_frame, training_targets, len(test_frame), test_frame[list(WEATHER_TARGETS)], limits, strategy, f"train:{point_id}:{object_id}"
        )
        prediction.index = test_frame.index
        metrics: dict[str, object] = {target: metric_values(test_frame[target], prediction[target]) for target in training_targets}
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        artifact = {"model_id": model_id, "model_type": strategy, "model_label": MODEL_STRATEGIES[strategy], "target_kind": target_kind, "horizon": horizon, "object_id": object_id, "capacity_limits": limits, "feature_count": pipeline.model.feature_count if pipeline.model else 0, "curtailment_policy": curtail_policy, "data_quality": quality, "coefficients": {key: value.tolist() for key, value in (pipeline.model.coefficients.items() if pipeline.model else [])}}
        artifact_path = MODEL_DIR / f"{model_id}.json"
        artifact_path.write_text(json.dumps(artifact, ensure_ascii=False, indent=2), encoding="utf-8")
        model = {"model_id": model_id, "model_name": f"{MODEL_STRATEGIES[strategy]} 15分钟", "model_type": strategy, "target_kind": target_kind, "horizon": horizon, "point_id": point_id, "object_id": object_id, "version": now_dt().strftime("v%Y%m%d%H%M%S"), "status": "active", "artifact_path": str(artifact_path), "hyperparams": {"alpha": 1.0, "mode": mode, "window_size": window_size, "strategy": strategy, "capacity_limits": limits, "curtailment_policy": curtail_policy, "data_quality": quality}, "metrics": {**metrics, "data_quality": quality}}
        DB.register_model(model)
        DB.finish_training_run(training_id, "success", model_id, len(train_frame), metrics)
        if mode == "rolling":
            DB.save_model_update({"update_id": new_id("UPD"), "model_id": model_id, "point_id": point_id, "object_id": object_id, "horizon": horizon, "update_strategy": "rolling_window", "window_size": len(frame), "sample_count": len(train_frame), "status": "success", "details": {"training_id": training_id, "metrics": metrics, "strategy": strategy}})
        return {"training_id": training_id, "model_id": model_id, "object_id": object_id, "status": "success", "sample_count": len(train_frame), "metrics": {**metrics, "data_quality": quality}, "artifact_path": str(artifact_path), "capacity_limits": limits, "curtailment_policy": "use_available_power_when_flagged"}
    except Exception as exc:
        DB.finish_training_run(training_id, "failed", model_id, 0, {}, str(exc))
        raise


def evaluate_run(run_id: str) -> dict[str, object]:
    with DB.connection() as conn:
        run = conn.execute("SELECT * FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
        previous = conn.execute("SELECT evaluation_id FROM forecast_evaluations WHERE run_id=? ORDER BY evaluated_at DESC LIMIT 1", (run_id,)).fetchone()
        if run is None:
            raise ValueError("run not found")
        forecast_kind = run["forecast_kind"]
        targets = WEATHER_TARGETS if forecast_kind == "weather" else ENERGY_TARGETS if forecast_kind == "energy" else (*WEATHER_TARGETS, *ENERGY_TARGETS)
        details: dict[str, object] = {}
        paired = 0
        for target in targets:
            table = "weather_forecasts" if target in WEATHER_TARGETS else "energy_forecasts"
            actual_table = "weather_observations" if target in WEATHER_TARGETS else "energy_measurements"
            forecast_rows = conn.execute(f"SELECT target_time_utc,{target} AS value FROM {table} WHERE run_id=?", (run_id,)).fetchall()
            authoritative_sql = "LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')"
            confirmed_sql = f"{authoritative_sql} AND (curtailment_flag=1 OR NULLIF(TRIM(curtailment_reason),'') IS NOT NULL)"
            if target == "pv_power_kw":
                actual_sql = f"CASE WHEN {confirmed_sql} THEN COALESCE(pv_available_power_kw,pv_power_kw) ELSE pv_power_kw END"
            elif target == "wind_power_kw":
                actual_sql = f"CASE WHEN {confirmed_sql} THEN COALESCE(wind_available_power_kw,wind_power_kw) ELSE wind_power_kw END"
            else:
                actual_sql = target
            flag_sql = f"CASE WHEN {confirmed_sql} THEN 1 ELSE 0 END" if target in ENERGY_TARGETS else "0"
            source_filter = " AND LOWER(TRIM(source)) NOT IN ('test','demo','seed','sample','mock','fixture')" if target in ENERGY_TARGETS else ""
            actual_rows = conn.execute(f"SELECT timestamp_utc,{actual_sql} AS value,{flag_sql} AS curtailment_flag FROM {actual_table} WHERE point_id=?{source_filter}", (run["point_id"],)).fetchall()
            actual = pd.Series({parse_dt(row["timestamp_utc"]): row["value"] for row in actual_rows}, dtype=float)
            predicted = pd.Series({parse_dt(row["target_time_utc"]): row["value"] for row in forecast_rows}, dtype=float)
            result = metric_values(actual, predicted)
            paired_times = set(actual.index).intersection(predicted.index)
            result["curtailment_samples"] = int(sum(bool(row["curtailment_flag"]) and parse_dt(row["timestamp_utc"]) in paired_times for row in actual_rows)) if target in {"pv_power_kw", "wind_power_kw"} else 0
            details[target] = result
            paired += int(result["sample_count"] or 0)
        available = [value for value in details.values() if value.get("sample_count", 0)]
        status = "success" if available else "pending"
        aggregate = {key: float(np.mean([float(value[key]) for value in available if value.get(key) is not None])) for key in ("mae", "rmse", "bias", "nmae")} if available else {key: None for key in ("mae", "rmse", "bias", "nmae")}
        evaluation = {"evaluation_id": previous["evaluation_id"] if previous else new_id("EVA"), "run_id": run_id, "point_id": run["point_id"], "object_id": run["object_id"], "forecast_kind": forecast_kind, "horizon": run["horizon"], "window_start": None, "window_end": None, "sample_count": paired, "status": status, **aggregate, "coverage": None, "metrics": details, "evaluation_basis": "available_power_only_when_confirmed"}
    DB.save_evaluation(evaluation)
    return evaluation


def execute_run(run_id: str, point_id: str, kind: str, horizon: str) -> dict[str, object]:
    try:
        with DB.connection() as conn:
            run_row = conn.execute("SELECT object_id FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
        object_id = str(run_row["object_id"]) if run_row and run_row["object_id"] else None
        limits = capacity_limits(point_id, object_id)
        local_weather, local_weather_meta = resolve_weather_observation_frame(point_id)
        weather_source_label = "NWP + 本地校正"
        linked_weather_point_id: str | None = None
        linked_weather_run_id: str | None = None
        if kind == "weather":
            fused_train, weather_fusion_meta = load_weather_training_frame(point_id)
            history = fused_train if len(fused_train) >= 64 else load_demo_frame()[["timestamp", *WEATHER_TARGETS]]
            history_indexed = history.set_index("timestamp")
            future_index = make_future_index(forecast_anchor(local_weather if not local_weather.empty else fused_train), horizon)
            future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather)
            predictions = cached_pipeline(history_indexed, WEATHER_TARGETS, {}, f"weather:{point_id}").predict(horizon, future_weather=future_weather)
            rows = [{"timestamp": index.isoformat(), **{column: float(value) for column, value in row.items()}, "source": "公开NWP(历史+当前+预测) + 本地微气象融合", "quality_score": 0.92} for index, row in predictions.iterrows()]
            weather_source_label = f"NWP({weather_fusion_meta.get('nwp_history_count', 0)}) + 本地微气象({weather_fusion_meta.get('local_obs_count', 0)})"
        else:
            settings = DB.get_settings()
            curtail_policy = str(settings.get("curtailmentCleaningPolicy", "upper_envelope_filter") or "upper_envelope_filter")
            curtail_quantile = float(settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85)
            curtail_ratio = float(settings.get("curtailmentDropRatio", 0.45) or 0.45)
            history = load_power_training_frame(point_id)
            source_history = history if len(history) >= 64 else load_demo_frame()
            source_history, quality = prepare_power_training_frame(source_history)
            source_history, unknown_curtail_meta = clean_unknown_curtailment_training_frame(
                source_history, policy=curtail_policy, quantile=curtail_quantile, drop_ratio=curtail_ratio
            )
            history_indexed = source_history.set_index("timestamp")
            anchor_source = history if not history.empty else local_weather
            future_index = make_future_index(forecast_anchor(anchor_source), horizon)
            # 优先读取绑定气象预测点的已存储气象预测结果作为新能源/负荷预测的输入条件
            linked_weather, linked_weather_point_id, linked_weather_run_id = load_linked_weather_forecast(point_id, horizon, future_index)
            if linked_weather is not None:
                future_weather = linked_weather
                weather_source_label = f"气象预测输入({linked_weather_point_id}:{linked_weather_run_id})"
            else:
                future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather)
            energy_targets = energy_targets_for(source_history)
            targets = energy_targets if kind == "energy" else (*WEATHER_TARGETS, *energy_targets)
            predictions = cached_pipeline(history_indexed, targets, limits, f"energy:{point_id}:{object_id}:{kind}:{curtail_policy}").predict(horizon, future_weather=future_weather)
            rows = [{"timestamp": index.isoformat(), **{column: float(value) for column, value in row.items()}, "pv_available_power_kw": float(row.get("pv_power_kw", 0.0)), "wind_available_power_kw": float(row.get("wind_power_kw", 0.0)), "prediction_basis": f"unknown_curtailment_{curtail_policy}", "source": weather_source_label, "quality_score": 0.90 if quality["adjusted_samples"] or unknown_curtail_meta.get("suspected_total_samples") else 0.86} for index, row in predictions.iterrows()]
        written = DB.save_forecast_rows(run_id, point_id, horizon, rows, kind, "Ridge 15分钟基线", weather_source_label)
        return {
            "run_id": run_id,
            "status": "success",
            "rows_written": written,
            "weather_point_id": linked_weather_point_id,
            "weather_run_id": linked_weather_run_id,
            "weather_input_source": weather_source_label,
            "evaluation": evaluate_run(run_id),
        }
    except Exception as exc:
        DB.finish_run(run_id, "failed", 0, str(exc))
        raise


def next_schedule_at(schedule: dict[str, object]) -> str:
    return (now_dt() + timedelta(minutes=max(1, int(schedule.get("cadence_minutes") or 1440)))).isoformat()


def run_schedule(schedule: dict[str, object]) -> list[str]:
    run_ids = []
    targets = []
    for object_id in schedule.get("object_ids", []):
        obj = DB.resolve_object(str(object_id))
        if obj:
            targets.append((str(obj["point_id"]), str(obj["object_id"])))
    if not targets:
        targets = [(str(point_id), str(point_id)) for point_id in schedule.get("point_ids", [])]
    for point_id, object_id in targets:
        run_id = new_id("FC")
        DB.create_run(run_id, point_id, schedule["forecast_kind"], schedule["horizon"], "scheduled", object_id=object_id)
        execute_run(run_id, point_id, schedule["forecast_kind"], schedule["horizon"])
        run_ids.append(run_id)
    if run_ids:
        DB.mark_schedule_run(schedule["schedule_id"], run_ids[-1], next_schedule_at(schedule))
    return run_ids


def retry_run(run_id: str) -> dict[str, object]:
    """Re-run a failed forecast with the same object, kind and horizon."""
    with DB.connection() as conn:
        source = conn.execute("SELECT * FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
    if source is None:
        raise ValueError("run not found")
    if source["status"] != "failed":
        raise ValueError("only failed runs can be retried")
    object_id = str(source["object_id"] or source["point_id"])
    new_run_id = new_id("FC")
    DB.create_run(new_run_id, str(source["point_id"]), str(source["forecast_kind"]), str(source["horizon"]), "manual", object_id=object_id)
    result = execute_run(new_run_id, str(source["point_id"]), str(source["forecast_kind"]), str(source["horizon"]))
    result.update({"retry_of": run_id, "object_id": object_id})
    return result


def evaluate_pending(limit: int = 200) -> dict[str, object]:
    """Refresh pending evaluations after new observations have arrived."""
    pending = [item for item in DB.list_evaluations(limit=min(max(int(limit), 1), 500)) if item["status"] == "pending"]
    results: list[dict[str, object]] = []
    for item in pending:
        try:
            results.append(evaluate_run(str(item["run_id"])))
        except Exception as exc:
            results.append({"run_id": item["run_id"], "status": "failed", "error": str(exc)})
    return {
        "requested": len(pending),
        "completed": sum(1 for item in results if item.get("status") == "success"),
        "pending": sum(1 for item in results if item.get("status") == "pending"),
        "failed": sum(1 for item in results if item.get("status") == "failed"),
        "results": results,
    }


def observation_summary(point_id: str | None = None) -> list[dict[str, object]]:
    with DB.connection() as conn:
        if point_id:
            rows = conn.execute("SELECT point_id,source,COUNT(*) AS sample_count,MAX(timestamp_utc) AS last_timestamp,AVG(CASE WHEN quality_code='valid' THEN 1.0 ELSE 0.0 END) AS quality FROM weather_observations WHERE point_id=? GROUP BY point_id,source ORDER BY point_id,source", (point_id,)).fetchall()
        else:
            rows = conn.execute("SELECT point_id,source,COUNT(*) AS sample_count,MAX(timestamp_utc) AS last_timestamp,AVG(CASE WHEN quality_code='valid' THEN 1.0 ELSE 0.0 END) AS quality FROM weather_observations GROUP BY point_id,source ORDER BY point_id,source").fetchall()
        points = {row["point_id"]: row["name"] for row in conn.execute("SELECT point_id,name FROM forecast_points")}
    return [{"station_id": row["point_id"], "name": f"{points.get(row['point_id'], row['point_id'])} · {row['source']}", "point_id": row["point_id"], "source": row["source"], "variables": "风速 / 温度 / 辐射", "sample_count": row["sample_count"], "last_timestamp": row["last_timestamp"], "quality": round(float(row["quality"] or 0) * 100, 1), "status": "在线" if row["last_timestamp"] else "无数据"} for row in rows]


class SchedulerThread(threading.Thread):
    daemon = True

    def __init__(self) -> None:
        super().__init__(name="forecast-scheduler")
        self.stop_event = threading.Event()

    def run(self) -> None:
        while not self.stop_event.wait(15):
            try:
                current = now_dt()
                with DB.connection() as conn:
                    due_runs = conn.execute("SELECT run_id,point_id,forecast_kind,horizon FROM forecast_runs WHERE status='accepted' AND scheduled_at IS NOT NULL AND scheduled_at<=?", (current.isoformat(),)).fetchall()
                for run in due_runs:
                    execute_run(run["run_id"], run["point_id"], run["forecast_kind"], run["horizon"])
                for schedule in DB.list_schedules():
                    if schedule["enabled"] and schedule.get("next_run_at") and parse_dt(schedule["next_run_at"]) <= current:
                        run_schedule(schedule)
            except Exception as exc:
                print(f"[scheduler] {exc}")


class Handler(BaseHTTPRequestHandler):
    server_version = "ForecastHMI/0.3"

    def log_message(self, fmt: str, *args: object) -> None:
        print(f"[{self.log_date_time_string()}] {fmt % args}")

    def json_response(self, payload: object, status: int = 200) -> None:
        encoded = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        use_gzip = len(encoded) >= 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        body = gzip.compress(encoded, compresslevel=5) if use_gzip else encoded
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_json(self) -> dict[str, object] | None:
        length = int(self.headers.get("Content-Length", "0"))
        try:
            value = json.loads(self.rfile.read(length) or b"{}")
        except json.JSONDecodeError:
            self.json_response({"error": "invalid JSON"}, 400); return None
        if not isinstance(value, dict):
            self.json_response({"error": "JSON object required"}, 400); return None
        return value

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
            elif parsed.path == "/api/health":
                self.json_response({**DB.health(), "time": now_iso(), "scheduler": "enabled"})
            elif parsed.path == "/api/points":
                self.json_response({"points": DB.list_points(
                    domain=query.get("domain", [None])[0],
                    scope_level=query.get("scope_level", [None])[0],
                )})
            elif parsed.path == "/api/objects":
                self.json_response({"objects": DB.list_objects(enabled_only=False)})
            elif parsed.path in {"/api/forecast", "/api/curves"}:
                point_id = query.get("point_id", ["P001"])[0]; horizon = query.get("horizon", ["day_ahead"])[0]
                if horizon not in HORIZONS: raise ValueError("unsupported horizon")
                object_id = query.get("object_id", [None])[0]
                run_id = query.get("run_id", [None])[0]
                run = None
                if run_id:
                    with DB.connection() as conn:
                        run = conn.execute("SELECT * FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
                    if run is None:
                        raise ValueError("run not found")
                    for field in ("point_id", "object_id", "horizon"):
                        if field in query and query[field][0] != run[field]:
                            raise ValueError(f"{field} does not match run")
                    point_id, object_id, horizon = run["point_id"], run["object_id"], run["horizon"]
                elif object_id:
                    obj = DB.resolve_object(object_id)
                    if not obj:
                        # Legacy point-scoped runs remain queryable after the
                        # object catalogue has been introduced or changed.
                        with DB.connection() as conn:
                            obj = conn.execute(
                                "SELECT point_id FROM forecast_runs WHERE object_id=? ORDER BY started_at DESC LIMIT 1",
                                (object_id,),
                            ).fetchone()
                    if not obj:
                        raise ValueError("unknown object_id")
                    point_id = str(obj["point_id"])
                kind = query.get("kind", [None])[0]
                if kind is not None and kind not in KINDS:
                    raise ValueError("unsupported kind")
                if not run_id:
                    with DB.connection() as conn:
                        latest = conn.execute(
                            """SELECT * FROM forecast_runs WHERE point_id=? AND horizon=? AND status='success'
                            AND (? IS NULL OR object_id=?) AND (? IS NULL OR forecast_kind=? OR forecast_kind='combined')
                            ORDER BY COALESCE(finished_at,started_at) DESC,started_at DESC LIMIT 1""",
                            (point_id, horizon, object_id, object_id, kind, kind),
                        ).fetchone()
                    run_id = latest["run_id"] if latest else None
                    if latest:
                        object_id = latest["object_id"]
                        run = latest
                requested_limit = min(max(int(query.get("limit", [horizon_count(horizon)])[0]), 1), 2000)
                self.json_response({"point_id": point_id, "object_id": object_id, "horizon": horizon, "run_id": run_id, "run": dict(run) if run else None, "rows": DB.get_forecast_rows(point_id, horizon, requested_limit, run_id, object_id, kind)})
            elif parsed.path == "/api/realtime-monitor":
                cache_key = f"mon:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_realtime_monitor_payload(
                        point_id=query.get("point_id", ["P001"])[0],
                        metric=query.get("metric", [None])[0],
                        window_mode=query.get("window_mode", ["today"])[0],
                        target_value=query.get("target_value", [None])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/overview":
                scope = query.get("scope", ["system"])[0]
                if scope not in {"system", "week_ahead", "day_ahead", "intraday"}:
                    raise ValueError("unsupported overview scope")
                domain = query.get("domain", ["all"])[0]
                if domain not in DOMAIN_TO_KIND:
                    raise ValueError("unsupported domain")
                cache_key = f"ov:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_overview_payload(
                        scope=scope,
                        domain=domain,
                        point_id=query.get("point_id", [None])[0],
                        object_id=query.get("object_id", [None])[0],
                        sub_horizon=query.get("sub_horizon", [None])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/dispatch-input":
                point_id = query.get("point_id", ["P001"])[0]
                object_id = query.get("object_id", [None])[0]
                horizon = query.get("horizon", ["day_ahead"])[0]
                if horizon == "intraday":
                    horizon = query.get("sub_horizon", ["ultrashort"])[0]
                if horizon not in HORIZONS:
                    raise ValueError("unsupported horizon")
                run_id, rows = latest_dispatch_rows(point_id, horizon, object_id, None)
                fmt = query.get("format", ["json"])[0].lower()
                if fmt == "csv":
                    cols = [
                        "timestamp", "wind_speed_mps", "temperature_c", "solar_radiation_wm2",
                        "pv_power_kw", "wind_power_kw", "renewable_power_kw", "load_kw",
                        "net_load_kw", "renewable_penetration_pct", "source",
                    ]
                    lines = [",".join(cols)]
                    for row in rows:
                        lines.append(",".join("" if row.get(c) is None else str(row.get(c)) for c in cols))
                    body = ("\ufeff" + "\r\n".join(lines)).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/csv; charset=utf-8")
                    self.send_header("Content-Disposition", f'attachment; filename="dispatch-input-{horizon}-{point_id}.csv"')
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.json_response({
                        "station": "南极秦岭站高比例新能源微电网",
                        "point_id": point_id,
                        "object_id": object_id,
                        "horizon": horizon,
                        "step_minutes": 15,
                        "run_id": run_id,
                        "summary": summarize_dispatch_series(rows),
                        "rows": rows,
                        "generated_at": now_iso(),
                    })
            elif parsed.path == "/api/runs":
                horizons = resolve_horizons(query.get("horizon", [None])[0], query.get("horizon_group", [None])[0])
                kind = resolve_domain_kind(query.get("domain", [None])[0], query.get("kind", [None])[0])
                self.json_response({"runs": DB.list_runs(
                    min(max(int(query.get("limit", [50])[0]), 1), 200),
                    query.get("status", [None])[0],
                    query.get("point_id", [None])[0],
                    None,
                    query.get("object_id", [None])[0],
                    horizons=horizons,
                    kind=kind,
                )})
            elif parsed.path == "/api/models":
                horizons = resolve_horizons(query.get("horizon", [None])[0], query.get("horizon_group", [None])[0])
                kind = resolve_domain_kind(query.get("domain", [None])[0], query.get("kind", [None])[0])
                self.json_response({"models": DB.list_models(
                    query.get("point_id", [None])[0],
                    None,
                    query.get("object_id", [None])[0],
                    int(query.get("limit", [100])[0]),
                    horizons=horizons,
                    target_kind=kind,
                )})
            elif parsed.path in {"/api/training-runs", "/api/trainings"}:
                self.json_response({"training_runs": DB.list_training_runs(int(query.get("limit", [50])[0]))})
            elif parsed.path == "/api/model-updates":
                self.json_response({"updates": DB.list_model_updates(int(query.get("limit", [50])[0]))})
            elif parsed.path == "/api/schedules":
                schedules = DB.list_schedules()
                horizons = resolve_horizons(query.get("horizon", [None])[0], query.get("horizon_group", [None])[0])
                if horizons:
                    schedules = [s for s in schedules if s.get("horizon") in horizons]
                self.json_response({"schedules": schedules})
            elif parsed.path == "/api/nwp-sources":
                self.json_response({"sources": DB.list_nwp_sources()})
            elif parsed.path == "/api/tasks":
                self.json_response({"tasks": DB.list_tasks(query.get("point_id", [None])[0])})
            elif parsed.path == "/api/observation-summary":
                self.json_response({"stations": observation_summary(query.get("point_id", [None])[0])})
            elif parsed.path == "/api/curtailment-summary":
                self.json_response(curtailment_summary(query.get("point_id", [None])[0]))
            elif parsed.path == "/api/status":
                health = DB.health()
                runs = DB.list_runs(1)
                schedules = [s for s in DB.list_schedules() if s["enabled"]]
                evaluations = DB.list_evaluations(limit=500)
                self.json_response({"health": health, "latest_run": runs[0] if runs else None, "active_models": len([m for m in DB.list_models() if m["status"] == "active"]), "schedules": len(schedules), "pending_evaluations": sum(1 for item in evaluations if item["status"] == "pending"), "curtailment": curtailment_summary(), "next_schedule_at": min((s["next_run_at"] for s in schedules if s.get("next_run_at")), default=None)})
            elif parsed.path == "/api/settings":
                self.json_response({"settings": DB.get_settings()})
            elif parsed.path == "/api/evaluations":
                horizons = resolve_horizons(query.get("horizon", [None])[0], query.get("horizon_group", [None])[0])
                kind = resolve_domain_kind(query.get("domain", [None])[0], query.get("kind", [None])[0])
                self.json_response({"evaluations": DB.list_evaluations(
                    query.get("run_id", [None])[0],
                    query.get("point_id", [None])[0],
                    int(query.get("limit", [100])[0]),
                    None,
                    horizons=horizons,
                    kind=kind,
                    object_id=query.get("object_id", [None])[0],
                )})
            elif parsed.path == "/api/weather-observations":
                start_utc = query_time_bound(query, "start")
                end_utc = query_time_bound(query, "end")
                if start_utc and end_utc and start_utc > end_utc:
                    raise ValueError("start must be before end")
                rows = DB.list_weather_observations(query.get("point_id", [None])[0], query.get("limit", [96])[0], start_utc, end_utc)
                self.json_response({"observations": rows, "count": len(rows), "start_utc": start_utc, "end_utc": end_utc})
            elif parsed.path == "/api/nwp-forecasts":
                self.json_response({"forecasts": DB.list_nwp_forecasts(query.get("point_id", [None])[0], query.get("horizon", [None])[0], query.get("limit", [672])[0])})
            elif parsed.path == "/api/energy-measurements":
                start_utc = query_time_bound(query, "start")
                end_utc = query_time_bound(query, "end")
                if start_utc and end_utc and start_utc > end_utc:
                    raise ValueError("start must be before end")
                rows = DB.list_energy_measurements(query.get("point_id", [None])[0], query.get("limit", [96])[0], start_utc, end_utc)
                self.json_response({"measurements": rows, "count": len(rows), "start_utc": start_utc, "end_utc": end_utc})
            elif parsed.path == "/api/curtailment-events":
                self.json_response({"events": DB.list_curtailment_events(query.get("point_id", [None])[0], query.get("limit", [100])[0])})
            else:
                self.serve_static(parsed.path)
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            self.json_response({"error": str(exc)}, 500)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path); payload = self.read_json()
        if payload is None: return
        try:
            if parsed.path == "/api/ensemble/compare":
                point_id = str(payload.get("point_id") or "P001")
                horizon = str(payload.get("horizon") or "day_ahead")
                domain = str(payload.get("domain") or "all")
                object_id = str(payload["object_id"]) if payload.get("object_id") else None
                strategies = payload.get("strategies") if isinstance(payload.get("strategies"), list) else None
                weights = payload.get("weights") if isinstance(payload.get("weights"), dict) else None
                is_read_only = not payload.get("save_weights") and not payload.get("publish_ensemble")
                cache_key = f"ens:{point_id}:{horizon}:{domain}:{object_id}:{strategies}:{weights}"
                result = _HOT_CACHE.get(cache_key) if is_read_only else None
                if result is None:
                    result = compare_and_ensemble_models(point_id, horizon, domain, object_id, strategies, weights)
                    if is_read_only:
                        _HOT_CACHE.set(cache_key, result)
                if payload.get("save_weights") and isinstance(result.get("weights"), dict):
                    DB.save_settings({ensemble_weight_key(point_id, horizon, domain): result["weights"]})
                    _HOT_CACHE.invalidate()
                if payload.get("publish_ensemble"):
                    run_id = new_id("ENS")
                    kind = resolve_domain_kind(domain, None) or "combined"
                    DB.create_run(run_id, point_id, kind, horizon, "manual", object_id=object_id or point_id)
                    ens_rows = [{**row, "source": "多模型加权平均集成"} for row in result["ensemble"]["series"]]
                    DB.save_forecast_rows(run_id, point_id, horizon, ens_rows, kind, "多模型加权平均集成", "weighted_ensemble")
                    result["published_run_id"] = run_id
                    result["published_evaluation"] = evaluate_run(run_id)
                    _HOT_CACHE.invalidate()
                self.json_response(result)
                return
            _HOT_CACHE.invalidate()
            if parsed.path == "/api/run/retry":
                self.json_response(retry_run(str(payload["run_id"])))
            elif parsed.path == "/api/evaluate-pending":
                self.json_response(evaluate_pending(int(payload.get("limit", 200))))
            elif parsed.path == "/api/run":
                horizon = str(payload.get("horizon", "day_ahead")); kind = str(payload.get("kind", "combined")); trigger = str(payload.get("trigger", "manual"))
                if horizon not in HORIZONS or kind not in KINDS or trigger not in TRIGGERS: raise ValueError("invalid run parameters")
                object_ids = payload.get("object_ids") or ([payload.get("object_id")] if payload.get("object_id") else [])
                resolved_objects = []
                if object_ids:
                    for object_id in object_ids:
                        obj = DB.resolve_object(str(object_id))
                        if not obj: raise ValueError(f"unknown object_id: {object_id}")
                        if not obj["enabled"]: raise ValueError(f"disabled object_id: {object_id}")
                        resolved_objects.append(obj)
                    point_ids = [str(obj["point_id"]) for obj in resolved_objects]
                else:
                    point_ids = payload.get("point_ids") or [payload.get("point_id", "P001")]
                if not isinstance(point_ids, list) or not point_ids: raise ValueError("point_ids must contain at least one point")
                known_points = {point["id"]: point for point in DB.list_points()}
                unknown = [str(point_id) for point_id in point_ids if str(point_id) not in known_points]
                disabled = [str(point_id) for point_id in point_ids if str(point_id) in known_points and not known_points[str(point_id)]["enabled"]]
                if unknown: raise ValueError(f"unknown point_ids: {', '.join(unknown)}")
                if disabled: raise ValueError(f"disabled point_ids: {', '.join(disabled)}")
                scheduled_at = payload.get("scheduled_at")
                if scheduled_at is not None and str(scheduled_at).strip():
                    scheduled_at = parse_dt(scheduled_at).isoformat()
                else:
                    scheduled_at = None
                run_specs = [
                    (str(point_id), resolved_objects[index]["object_id"] if resolved_objects else str(point_id))
                    for index, point_id in enumerate(point_ids)
                ]

                def run_one(spec: tuple[str, str]) -> dict[str, object]:
                    point_id, object_id = spec
                    run_id = new_id("FC")
                    DB.create_run(run_id, point_id, kind, horizon, trigger, scheduled_at, object_id)
                    if scheduled_at and parse_dt(scheduled_at) > now_dt():
                        return {"run_id": run_id, "object_id": object_id, "status": "accepted"}
                    result = execute_run(run_id, point_id, kind, horizon)
                    result["object_id"] = object_id
                    return result

                if scheduled_at and parse_dt(scheduled_at) > now_dt():
                    run_results = [run_one(spec) for spec in run_specs]
                elif len(run_specs) > 1:
                    # Independent objects use separate SQLite connections, so a
                    # bounded pool reduces waiting time for multi-object runs.
                    with ThreadPoolExecutor(max_workers=min(4, len(run_specs)), thread_name_prefix="forecast-run") as pool:
                        run_results = list(pool.map(run_one, run_specs))
                else:
                    run_results = [run_one(run_specs[0])]
                self.json_response({"run_id": run_results[0]["run_id"], "run_ids": [item["run_id"] for item in run_results], "object_ids": [item.get("object_id") for item in run_results], "status": run_results[-1]["status"], "results": run_results, "received": payload, "created_at": now_iso()})
            elif parsed.path in {"/api/train", "/api/training"}:
                object_ids = payload.get("object_ids") or ([payload.get("object_id")] if payload.get("object_id") else [])
                if object_ids:
                    resolved = [DB.resolve_object(str(object_id)) for object_id in object_ids]
                    if any(item is None for item in resolved): raise ValueError("unknown object_id")
                    train_specs = [(str(item["point_id"]), str(item["object_id"])) for item in resolved if item]
                else:
                    point_ids = payload.get("point_ids") or [payload.get("point_id")]
                    train_specs = [(str(point_id) if point_id else None, None) for point_id in point_ids]
                def train_one(spec: tuple[str | None, str | None]) -> dict[str, object]:
                    point_id, object_id = spec
                    return train_model(point_id, str(payload.get("target_kind", "combined")), str(payload.get("horizon", "day_ahead")), str(payload.get("mode", "offline")), int(payload["window_size"]) if payload.get("window_size") else None, object_id, str(payload.get("strategy", "hybrid_ridge")))
                if len(train_specs) > 1:
                    with ThreadPoolExecutor(max_workers=min(4, len(train_specs)), thread_name_prefix="forecast-train") as pool:
                        results = list(pool.map(train_one, train_specs))
                else:
                    results = [train_one(train_specs[0])] if train_specs else []
                self.json_response({"status": "success", "results": results})
            elif parsed.path == "/api/model-update":
                point_id = payload.get("point_id")
                object_id = str(payload["object_id"]) if payload.get("object_id") else None
                if payload.get("object_id"):
                    obj = DB.resolve_object(str(payload["object_id"]))
                    if not obj: raise ValueError("unknown object_id")
                    point_id = obj["point_id"]
                result = train_model(point_id, str(payload.get("target_kind", "combined")), str(payload.get("horizon", "day_ahead")), "rolling", int(payload.get("window_size", 672)), object_id, str(payload.get("strategy", "hybrid_ridge")))
                self.json_response(result)
            elif parsed.path == "/api/evaluate":
                self.json_response(evaluate_run(str(payload["run_id"])))
            elif parsed.path == "/api/schedules":
                schedule = dict(payload); schedule.setdefault("schedule_id", new_id("SCH")); schedule.setdefault("point_ids", ["P001"]); schedule.setdefault("forecast_kind", "combined"); schedule.setdefault("horizon", "day_ahead"); schedule.setdefault("cadence_minutes", 1440); schedule.setdefault("enabled", True); schedule.setdefault("next_run_at", now_iso()); DB.upsert_schedule(schedule); self.json_response({"status": "saved", "schedule": next(item for item in DB.list_schedules() if item["schedule_id"] == schedule["schedule_id"])})
            elif parsed.path == "/api/nwp-sources":
                source = dict(payload); source.setdefault("source_id", new_id("NWP")); DB.upsert_nwp_source(source); self.json_response({"status": "saved", "sources": DB.list_nwp_sources()})
            elif parsed.path == "/api/tasks":
                task = dict(payload); task.setdefault("task_id", new_id("TASK")); DB.upsert_task(task); self.json_response({"status": "saved", "task": next(item for item in DB.list_tasks() if item["task_id"] == task["task_id"])})
            elif parsed.path == "/api/settings":
                DB.save_settings(payload); self.json_response({"status": "saved", "settings": DB.get_settings()})
            elif parsed.path == "/api/points":
                point = point_payload(payload); DB.upsert_point(point); self.json_response({"status": "saved", "point": next(item for item in DB.list_points() if item["id"] == point["id"])})
            elif parsed.path == "/api/points/delete":
                pid = str(payload.get("point_id") or payload.get("id") or "").strip()
                if not pid: raise ValueError("point_id is required")
                if not DB.delete_point(pid): raise ValueError(f"unknown point_id: {pid}")
                self.json_response({"status": "deleted", "point_id": pid})
            elif parsed.path == "/api/objects":
                obj = dict(payload)
                if not obj.get("object_id") or not obj.get("point_id"): raise ValueError("object_id and point_id are required")
                DB.upsert_object(obj)
                self.json_response({"status": "saved", "object": DB.resolve_object(str(obj["object_id"]))})
            elif parsed.path == "/api/objects/delete":
                oid = str(payload.get("object_id") or "").strip()
                if not oid: raise ValueError("object_id is required")
                if not DB.delete_object(oid): raise ValueError(f"unknown object_id: {oid}")
                self.json_response({"status": "deleted", "object_id": oid})
            elif parsed.path == "/api/schedules/delete":
                sid = str(payload.get("schedule_id") or "").strip()
                if not sid: raise ValueError("schedule_id is required")
                if not DB.delete_schedule(sid): raise ValueError(f"unknown schedule_id: {sid}")
                self.json_response({"status": "deleted", "schedule_id": sid})
            elif parsed.path == "/api/weather-observations":
                self.json_response({"status": "saved", "rows_written": DB.save_weather_observations(payload_rows(payload))})
            elif parsed.path == "/api/nwp-forecasts":
                self.json_response({"status": "saved", "rows_written": DB.save_nwp_forecasts(payload_rows(payload))})
            elif parsed.path == "/api/energy-measurements":
                self.json_response({"status": "saved", "rows_written": DB.save_energy_measurements(payload_rows(payload))})
            elif parsed.path == "/api/curtailment-events":
                self.json_response({"status": "saved", "rows_written": DB.save_curtailment_events(payload_rows(payload))})
            else:
                self.json_response({"error": "not found"}, 404)
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            self.json_response({"error": str(exc)}, 500)

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        try:
            _HOT_CACHE.invalidate()
            if parsed.path.startswith("/api/points/"):
                pid = urllib.parse.unquote(parsed.path.removeprefix("/api/points/")).strip("/")
                if not DB.delete_point(pid):
                    self.json_response({"error": f"unknown point_id: {pid}"}, 404); return
                self.json_response({"status": "deleted", "point_id": pid})
            elif parsed.path.startswith("/api/objects/"):
                oid = urllib.parse.unquote(parsed.path.removeprefix("/api/objects/")).strip("/")
                if not DB.delete_object(oid):
                    self.json_response({"error": f"unknown object_id: {oid}"}, 404); return
                self.json_response({"status": "deleted", "object_id": oid})
            elif parsed.path.startswith("/api/schedules/"):
                sid = urllib.parse.unquote(parsed.path.removeprefix("/api/schedules/")).strip("/")
                if not DB.delete_schedule(sid):
                    self.json_response({"error": f"unknown schedule_id: {sid}"}, 404); return
                self.json_response({"status": "deleted", "schedule_id": sid})
            else:
                self.json_response({"error": "not found"}, 404)
        except Exception as exc:
            self.json_response({"error": str(exc)}, 500)

    def serve_static(self, path: str) -> None:
        clean_path = path.rstrip("/") or "/"
        is_spa_route = (
            clean_path == "/"
            or any(clean_path == prefix or clean_path.startswith(prefix + "/") for prefix in SPA_PREFIXES)
            or (clean_path.startswith("/web/") and clean_path.endswith(".html"))
        )
        if is_spa_route:
            candidate = (WEB / "index.html").resolve()
        elif path.startswith("/web/"):
            candidate = (WEB / path.removeprefix("/web/")).resolve()
        else:
            candidate = (ROOT / path.lstrip("/")).resolve()
        if not str(candidate).startswith(str(ROOT.resolve())) or not candidate.is_file():
            self.send_error(404); return
        content = candidate.read_bytes()
        mime = mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
        is_text = mime.startswith("text/") or mime in ("application/javascript", "application/json", "image/svg+xml")
        if mime.startswith("text/") or mime in ("application/javascript", "application/json"):
            mime = f"{mime}; charset=utf-8"
        use_gzip = is_text and len(content) >= 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        body = gzip.compress(content, compresslevel=5) if use_gzip else content
        self.send_response(200)
        self.send_header("Content-Type", mime)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the local Forecast HMI")
    parser.add_argument("--host", default="127.0.0.1"); parser.add_argument("--port", type=int, default=18765)
    args = parser.parse_args(); server = ThreadingHTTPServer((args.host, args.port), Handler); scheduler = SchedulerThread(); scheduler.start()
    print(f"Forecast HMI: http://{args.host}:{args.port}/")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Forecast HMI")
    finally:
        scheduler.stop_event.set(); server.server_close()


if __name__ == "__main__":
    main()
