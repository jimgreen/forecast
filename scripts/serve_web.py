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
import os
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
MODEL_DIR = Path(os.environ.get("FORECAST_MODEL_DIR", str(ROOT / "data" / "models")))
sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline.cache import PipelineCache  # noqa: E402
from forecast_pipeline.pipeline import IntegratedForecastPipeline  # noqa: E402
from forecast_pipeline.fusion import fuse_weather  # noqa: E402
from forecast_pipeline.providers import MultiSourceNWPProvider, OpenMeteoProvider  # noqa: E402
from forecast_pipeline.schema import WEATHER_COLUMNS, make_future_index  # noqa: E402
from forecast_pipeline.storage import ForecastDB, seed_from_demo_csv, seed_multi_source_nwp_forecasts  # noqa: E402
from forecast_pipeline.device_catalog import load_model_devices, load_samp_points  # noqa: E402
from forecast_pipeline.analytics import (  # noqa: E402
    AnalyticsService,
    DOMAIN_TO_KIND,
    ENERGY_TARGETS,
    HORIZONS,
    HORIZON_GROUPS,
    KINDS,
    WEATHER_TARGETS,
    default_history_center_config,
    default_micro_weather_config,
    enrich_dispatch_rows,
    history_center_config_key,
    metric_values,
    micro_weather_config_key,
    resolve_domain_kind,
    resolve_horizons,
    summarize_dispatch_series,
)

DB = ForecastDB()
DB.initialize()
DB.seed_defaults()
seed_from_demo_csv(DB, DATA)
seed_multi_source_nwp_forecasts(DB, DATA)

TRIGGERS = {"manual", "scheduled", "api", "seed"}
SPA_PREFIXES = ("/screen", "/dashboard", "/home", "/system", "/data-sources", "/points", "/training", "/launch", "/realtime-monitor", "/stats", "/evaluation", "/settings", "/logs", "/week-ahead", "/day-ahead", "/intraday")


class _RuntimeProxy:
    """将模块命名空间代理给 AnalyticsService，兼容 spec_from_file_location 隔离加载。"""

    def __init__(self, ns: dict[str, object]) -> None:
        self._ns = ns

    def __getattr__(self, name: str) -> object:
        return self._ns[name]


_ANALYTICS = AnalyticsService(_RuntimeProxy(globals()))


def latest_dispatch_rows(
    point_id: str,
    horizon: str,
    object_id: str | None = None,
    kind: str | None = None,
) -> tuple[str | None, list[dict[str, object]]]:
    return _ANALYTICS.latest_dispatch_rows(point_id, horizon, object_id, kind)


def build_nwp_compare_payload(
    point_id: str = "P008",
    horizon: str = "day_ahead",
    metric: str = "wind_speed_mps",
) -> dict[str, object]:
    return _ANALYTICS.build_nwp_compare_payload(point_id, horizon, metric)


def build_micro_weather_payload(
    point_id: str = "P008",
    horizon: str = "day_ahead",
    metric: str = "wind_speed_mps",
) -> dict[str, object]:
    return _ANALYTICS.build_micro_weather_payload(point_id, horizon, metric)


def build_history_center_payload(
    point_id: str = "P001",
    horizon: str = "day_ahead",
    metric: str = "renewable_power_kw",
) -> dict[str, object]:
    return _ANALYTICS.build_history_center_payload(point_id, horizon, metric)


def build_daily_dashboard_payload(
    point_id: str = "P001",
    day: str = "today",
    target_date: str | None = None,
) -> dict[str, object]:
    return _ANALYTICS.build_daily_dashboard_payload(point_id, day, target_date)


def build_period_stats_payload(
    point_id: str = "P001",
    granularity: str = "day",
    target: str | None = None,
    metric: str = "renewable_power_kw",
    horizon: str = "day_ahead",
) -> dict[str, object]:
    return _ANALYTICS.build_period_stats_payload(point_id, granularity, target, metric, horizon)


def build_stats_overview_payload(
    point_id: str = "P001",
    metric: str = "renewable_power_kw",
    horizon: str = "day_ahead",
) -> dict[str, object]:
    return _ANALYTICS.build_stats_overview_payload(point_id, metric, horizon)


def fetch_multi_source_nwp_now(
    point_id: str = "P008",
    horizon: str = "day_ahead",
    mode: str = "forecast",
    source_ids: list[str] | None = None,
) -> dict[str, object]:
    return _ANALYTICS.fetch_multi_source_nwp_now(point_id, horizon, mode, source_ids)


def build_realtime_monitor_payload(
    point_id: str = "P001",
    metric: str | None = None,
    window_mode: str = "today",
    target_value: str | None = None,
) -> dict[str, object]:
    return _ANALYTICS.build_realtime_monitor_payload(point_id, metric, window_mode, target_value)


def build_overview_payload(
    scope: str = "system",
    domain: str = "all",
    point_id: str | None = None,
    object_id: str | None = None,
    sub_horizon: str | None = None,
) -> dict[str, object]:
    return _ANALYTICS.build_overview_payload(scope, domain, point_id, object_id, sub_horizon)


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
    """从三库 SQLite3 数据库读取全要素基线历史（严禁运行时直读外部 CSV）。"""
    return _load_demo_frame_cached().copy()


def _load_demo_frame_cached() -> pd.DataFrame:
    """100% 从三库数据库（实测表优先，预测表兜底）装配标准 15min 气象+新能源+负荷表。"""
    with DB.connection() as conn:
        rows = conn.execute(
            """SELECT e.timestamp_utc AS timestamp,
                      COALESCE(w.wind_speed_mps, wp.wind_speed_mps) AS wind_speed_mps,
                      COALESCE(w.temperature_c, wp.temperature_c) AS temperature_c,
                      COALESCE(w.solar_radiation_wm2, wp.solar_radiation_wm2) AS solar_radiation_wm2,
                      e.pv_power_kw, e.wind_power_kw, e.load_kw
               FROM energy_measurements e
               LEFT JOIN weather_db.weather_observations w
                 ON w.point_id = e.point_id AND w.timestamp_utc = e.timestamp_utc
               LEFT JOIN weather_db.weather_observations wp
                 ON wp.point_id = 'P008' AND wp.timestamp_utc = e.timestamp_utc
               WHERE e.point_id = 'P001'
               ORDER BY e.timestamp_utc"""
        ).fetchall()
        if len(rows) < 64:
            rows = conn.execute(
                """SELECT e.target_time_utc AS timestamp,
                          w.wind_speed_mps, w.temperature_c, w.solar_radiation_wm2,
                          e.pv_power_kw, e.wind_power_kw, e.load_kw
                   FROM energy_forecasts e
                   LEFT JOIN weather_db.weather_forecasts w
                     ON w.run_id = e.run_id AND w.target_time_utc = e.target_time_utc
                   WHERE e.point_id = 'P001' AND e.horizon = 'week_ahead'
                   ORDER BY e.target_time_utc"""
            ).fetchall()
        if not rows:
            rows = conn.execute(
                """SELECT e.target_time_utc AS timestamp,
                          w.wind_speed_mps, w.temperature_c, w.solar_radiation_wm2,
                          e.pv_power_kw, e.wind_power_kw, e.load_kw
                   FROM energy_forecasts e
                   LEFT JOIN weather_db.weather_forecasts w
                     ON w.run_id = e.run_id AND w.target_time_utc = e.target_time_utc
                   ORDER BY e.target_time_utc LIMIT 672"""
            ).fetchall()
    if not rows:
        return pd.DataFrame(columns=["timestamp", *WEATHER_TARGETS, *ENERGY_TARGETS])
    frame = pd.DataFrame([dict(r) for r in rows])
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")
    for col in (*WEATHER_TARGETS, *ENERGY_TARGETS):
        frame[col] = pd.to_numeric(frame[col], errors="coerce")
    return frame.sort_values("timestamp").drop_duplicates("timestamp", keep="last").reset_index(drop=True)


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
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")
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
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")
    for column in WEATHER_TARGETS:
        frame[column] = pd.to_numeric(frame[column], errors="coerce")
    # 应用本地微气象配置中心定义的极地传感器物理界限质控
    mw_cfg = DB.get_settings().get(micro_weather_config_key(point_id))
    qc_policy = str((mw_cfg or {}).get("qc_policy") or "polar_physical_bounds") if isinstance(mw_cfg, dict) else "polar_physical_bounds"
    if qc_policy in {"polar_physical_bounds", "strict_spike_filter"}:
        frame["wind_speed_mps"] = frame["wind_speed_mps"].clip(0.0, 45.0)
        frame["temperature_c"] = frame["temperature_c"].clip(-75.0, 25.0)
        frame["solar_radiation_wm2"] = frame["solar_radiation_wm2"].clip(0.0, 1400.0)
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
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")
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
        nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True, format="ISO8601")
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
        demo["timestamp"] = pd.to_datetime(demo["timestamp"], utc=True, format="ISO8601")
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
        nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True, format="ISO8601")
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
        provider_frame = template.set_index(pd.to_datetime(template["timestamp"], utc=True, format="ISO8601"))[list(WEATHER_TARGETS)]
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
    settings = DB.get_settings()
    mw_cfg = settings.get(micro_weather_config_key(point_id))
    bias_window = int((mw_cfg.get("bias_window") if isinstance(mw_cfg, dict) and mw_cfg.get("bias_window") else None) or settings.get("biasWindow", 96) or 96)
    fused = fuse_weather(nwp, local=local, bias_window=bias_window)
    return fused.reindex(future_index)[list(WEATHER_TARGETS)].interpolate(method="time").ffill().bfill()


_PIPELINE_CACHE = PipelineCache(maxsize=16)


def _db_files_signature() -> tuple[tuple[str, int, int], ...]:
    """返回三库 SQLite3 及其 WAL 文件的 (路径, mtime_ns, size) 签名，用于感知外部 RTDB 写入。"""
    sig: list[tuple[str, int, int]] = []
    for base in (DB.renewgen_path, DB.load_path, DB.weather_path):
        for candidate in (base, Path(f"{base}-wal")):
            try:
                st = candidate.stat()
                sig.append((str(candidate), st.st_mtime_ns, st.st_size))
            except OSError:
                sig.append((str(candidate), 0, 0))
    return tuple(sig)


class _HotResponseCache:
    """线程安全、感知三库文件变动与写自动失效的轻量热点接口缓存，外部 RTDB 写入后零延迟刷新。"""

    def __init__(self, ttl_seconds: float = 15.0, maxsize: int = 64) -> None:
        self.ttl = ttl_seconds
        self.maxsize = maxsize
        self._lock = threading.Lock()
        self._store: dict[str, tuple[float, object]] = {}
        self._db_sig: tuple[tuple[str, int, int], ...] = ()

    def get(self, key: str) -> object | None:
        now = time.monotonic()
        sig = _db_files_signature()
        with self._lock:
            if sig != self._db_sig:
                self._store.clear()
                self._db_sig = sig
                return None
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
        sig = _db_files_signature()
        with self._lock:
            if sig != self._db_sig:
                self._store.clear()
                self._db_sig = sig
            if len(self._store) >= self.maxsize:
                oldest = min(self._store.items(), key=lambda kv: kv[1][0])[0]
                self._store.pop(oldest, None)
            self._store[key] = (now + self.ttl, value)

    def invalidate(self) -> None:
        with self._lock:
            self._store.clear()
            self._db_sig = ()


_HOT_CACHE = _HotResponseCache(ttl_seconds=15.0, maxsize=64)


def cached_pipeline(history, targets, capacity_limits, cache_scope):
    return _PIPELINE_CACHE.get(history, targets, capacity_limits, cache_scope)


def load_template_rows(horizon: str) -> list[dict[str, object]]:
    """从三库 SQLite3 数据库装配标准模板行，不依赖外部 CSV 文件。"""
    frame = _load_demo_frame_cached()
    if frame.empty:
        return []
    rows: list[dict[str, object]] = []
    limit = horizon_count(horizon)
    for _, row in frame.head(limit).iterrows():
        ts = row.get("timestamp")
        if pd.isna(ts):
            continue
        item: dict[str, object] = {
            "timestamp": pd.Timestamp(ts).isoformat(),
            "source": "SQLite3 三库基线",
        }
        for key in (*ENERGY_TARGETS, *WEATHER_TARGETS):
            val = row.get(key)
            item[key] = 0.0 if val is None or pd.isna(val) else float(val)
        rows.append(item)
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
    if "device_ids" in point and not isinstance(point["device_ids"], list):
        raise ValueError("device_ids must be an array")
    if "samp_point_id" in point and point["samp_point_id"] is not None:
        point["samp_point_id"] = str(point["samp_point_id"]).strip()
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
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")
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


def apply_strategy_postprocess(
    base_pred: pd.DataFrame,
    history_indexed: pd.DataFrame,
    targets: tuple[str, ...],
    future_weather: pd.DataFrame,
    limits: dict[str, float],
    strategy: str,
) -> pd.DataFrame:
    """对基线岭回归推理结果施加指定策略后处理（供在线预测与模型文件加载推理共用）。"""
    if strategy == "hybrid_ridge":
        return base_pred

    if strategy == "ridge_baseline":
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
        out = base_pred.copy()
        if not history_indexed.empty:
            hist_tod = history_indexed.copy()
            hist_tod["_slot"] = hist_tod.index.hour * 4 + hist_tod.index.minute // 15
            avail_cols = [c for c in targets if c in hist_tod.columns]
            if avail_cols:
                slot_means = hist_tod.groupby("_slot")[avail_cols].mean()
                pred_slots = out.index.hour * 4 + out.index.minute // 15
                for col in avail_cols:
                    seasonal = pd.Series([slot_means[col].get(s, np.nan) for s in pred_slots], index=out.index)
                    seasonal = seasonal.fillna(out[col])
                    out[col] = 0.65 * seasonal + 0.35 * out[col]
                    if col in limits:
                        out[col] = out[col].clip(0.0, limits[col])
                    elif col in ENERGY_TARGETS or col in ("wind_speed_mps", "solar_radiation_wm2"):
                        out[col] = out[col].clip(lower=0.0)
        return out

    if strategy == "nonlinear_boost":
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
    return apply_strategy_postprocess(base_pred, history_indexed, targets, future_weather, limits, strategy)


def ensemble_weight_key(point_id: str, horizon: str, domain: str = "all") -> str:
    return f"ensembleWeights.{point_id}.{horizon}.{domain}"


def compare_and_ensemble_models(
    point_id: str,
    horizon: str,
    domain: str = "all",
    object_id: str | None = None,
    strategies: list[str] | None = None,
    custom_weights: dict[str, float] | None = None,
    target_date: str | None = None,
) -> dict[str, object]:
    """对同一预测点运行多种已训练/候选模型，横向比较误差并生成加权平均集成结果（支持指定查询日期）。"""
    if horizon not in HORIZONS:
        raise ValueError("unsupported horizon")
    kind = resolve_domain_kind(domain, None) or "combined"
    selected_strategies = [s for s in (strategies or ["hybrid_ridge", "ridge_baseline", "seasonal_persistence", "nonlinear_boost"]) if s in MODEL_STRATEGIES and s != "weighted_ensemble"]
    if not selected_strategies:
        selected_strategies = ["hybrid_ridge", "ridge_baseline"]

    date_str = str(target_date).strip()[:10] if target_date else None
    if date_str and len(date_str) != 10:
        date_str = None

    limits = capacity_limits(point_id, object_id)
    local_weather, _ = resolve_weather_observation_frame(point_id)
    bounds = DB.get_data_date_bounds(point_id, "weather" if kind == "weather" else domain)
    if kind == "weather":
        frame, _ = load_weather_training_frame(point_id)
        targets = WEATHER_TARGETS
    else:
        frame = load_power_training_frame(point_id)
        if not frame.empty:
            frame, _ = prepare_power_training_frame(frame)
            settings = DB.get_settings()
            frame, _ = clean_unknown_curtailment_training_frame(
                frame,
                policy=str(settings.get("curtailmentCleaningPolicy", "upper_envelope_filter")),
                quantile=float(settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85),
                drop_ratio=float(settings.get("curtailmentDropRatio", 0.45) or 0.45),
            )
        targets = ("load_kw",) if domain == "load" else ("pv_power_kw", "wind_power_kw") if domain == "renewable" else energy_targets_for(frame)

    def _empty_compare_result(reason: str) -> dict[str, object]:
        return {
            "point_id": point_id,
            "object_id": object_id,
            "horizon": horizon,
            "target_date": date_str,
            "domain": domain,
            "primary_target": targets[0] if targets else "renewable_power_kw",
            "has_data": False,
            "reason": reason,
            "available_date_range": bounds,
            "weights": {},
            "models": [],
            "ensemble": {
                "strategy": "weighted_ensemble",
                "name": MODEL_STRATEGIES["weighted_ensemble"],
                "metrics": {},
                "series": [],
            },
            "validation_scatter": [],
        }

    if frame.empty or len(frame) < 32:
        return _empty_compare_result("数据库暂无该点位足够的历史实测数据")

    steps = horizon_count(horizon)
    holdout = min(steps, max(16, len(frame) // 5))
    frame = frame.sort_values("timestamp").reset_index(drop=True)
    ts_series = pd.to_datetime(frame["timestamp"], utc=True, format="ISO8601")

    if date_str:
        day_start = pd.Timestamp(f"{date_str}T00:00:00Z")
        day_end = day_start + pd.Timedelta(minutes=15 * (steps - 1))
        in_day_mask = (ts_series >= day_start) & (ts_series <= day_end)
        before_mask = ts_series < day_start
        if int(in_day_mask.sum()) < 8 or int(before_mask.sum()) < 24:
            return _empty_compare_result(f"数据库在 {date_str} 暂无该点位可验证的实测记录")
        train_df = frame.loc[before_mask].copy().set_index("timestamp")
        val_df = frame.loc[in_day_mask].copy().set_index("timestamp")
        future_index = val_df.index
    else:
        train_df = frame.iloc[:-holdout].copy().set_index("timestamp")
        val_df = frame.iloc[-holdout:].copy().set_index("timestamp")
        future_index = make_future_index(forecast_anchor(frame), horizon)
    val_weather = val_df[list(WEATHER_TARGETS)] if all(c in val_df.columns for c in WEATHER_TARGETS) else fused_future_weather(point_id, horizon, val_df.index, local=local_weather)
    if date_str:
        future_weather = val_weather
    elif kind == "weather":
        future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather)
    else:
        linked_weather, _, _ = load_linked_weather_forecast(point_id, horizon, future_index)
        future_weather = linked_weather if linked_weather is not None else fused_future_weather(point_id, horizon, future_index, local=local_weather)

    saved_weights = DB.get_ensemble_weights(point_id, horizon, domain) or DB.get_settings().get(ensemble_weight_key(point_id, horizon, domain))
    model_results: list[dict[str, object]] = []
    val_preds: dict[str, pd.DataFrame] = {}
    fut_preds: dict[str, pd.DataFrame] = {}
    inv_rmse_scores: dict[str, float] = {}

    for strat in selected_strategies:
        val_pred = predict_with_strategy(train_df, targets, len(val_df), val_weather, limits, strat, f"val:{point_id}:{object_id}:{domain}:{date_str}")
        val_pred.index = val_df.index
        fut_pred = val_pred.copy() if date_str else predict_with_strategy(frame.set_index("timestamp"), targets, len(future_weather), future_weather, limits, strat, f"fut:{point_id}:{object_id}:{domain}")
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

    eff_date = date_str or (pd.Timestamp(val_df.index[0]).strftime("%Y-%m-%d") if len(val_df.index) else utc_now()[:10])
    try:
        DB.save_ensemble_comparisons(
            point_id,
            horizon,
            domain,
            eff_date,
            [
                *[{"strategy": m["strategy"], "metrics": m["metrics"], "weight": m["weight"], "sample_count": len(val_df)} for m in model_results],
                {"strategy": "weighted_ensemble", "metrics": ens_metrics, "weight": 1.0, "sample_count": len(val_df)},
            ],
        )
    except Exception:
        pass

    return {
        "point_id": point_id,
        "object_id": object_id,
        "horizon": horizon,
        "target_date": eff_date,
        "has_data": True,
        "available_date_range": bounds,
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
        hc_cfg = settings.get(history_center_config_key(point_id)) if point_id else None
        hc_cfg = hc_cfg if isinstance(hc_cfg, dict) else {}
        curtail_policy = str(hc_cfg.get("curtailment_policy") or settings.get("curtailmentCleaningPolicy", "upper_envelope_filter") or "upper_envelope_filter")
        curtail_quantile = float(hc_cfg.get("envelope_quantile") or settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85)
        curtail_ratio = float(hc_cfg.get("drop_ratio") or settings.get("curtailmentDropRatio", 0.45) or 0.45)
        configured_lookback = int(hc_cfg.get("lookback_steps") or 0) or None
        weather_fusion_meta: dict[str, object] = {}
        unknown_curtail_meta: dict[str, object] = {}
        _, local_weather_meta = resolve_weather_observation_frame(point_id)
        if target_kind == "weather":
            frame, weather_fusion_meta = load_weather_training_frame(point_id)
        else:
            frame = load_power_training_frame(point_id)
        quality: dict[str, object] = {
            "curtailment_samples": 0,
            "adjusted_samples": 0,
            "local_weather": local_weather_meta,
            "history_config": {"policy": curtail_policy, "quantile": curtail_quantile, "drop_ratio": curtail_ratio, "lookback_steps": configured_lookback},
        }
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
            frame = frame.tail(min(int(window_size or configured_lookback or 672), len(frame))).reset_index(drop=True)
        elif configured_lookback and len(frame) > configured_lookback:
            frame = frame.tail(configured_lookback).reset_index(drop=True)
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
        model_weights = pipeline.model.to_artifact() if pipeline.model else {"targets": list(training_targets), "alpha": 1.0, "feature_count": 0, "capacity_limits": limits, "coefficients": {}}
        artifact = {
            **model_weights,
            "model_id": model_id,
            "point_id": point_id,
            "object_id": object_id,
            "model_type": strategy,
            "strategy": strategy,
            "model_label": MODEL_STRATEGIES[strategy],
            "target_kind": target_kind,
            "horizon": horizon,
            "curtailment_policy": curtail_policy,
            "data_quality": quality,
            "trained_at": now_iso(),
        }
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


def resolve_model_artifact_for_run(
    point_id: str,
    kind: str,
    horizon: str,
    object_id: str | None = None,
    requested_model_id: str | None = None,
) -> tuple[dict[str, object] | None, dict[str, object] | None]:
    """按「显式指定 model_id → 当前 active 生效模型 → 无模型兜底」解析并读取磁盘权重文件。"""
    if requested_model_id:
        record = DB.get_model(requested_model_id)
        if record is None:
            raise ValueError(f"unknown model_id: {requested_model_id}")
        apath = Path(str(record.get("artifact_path") or ""))
        if not apath.is_file():
            raise ValueError(f"模型文件不存在: {apath}")
        artifact = json.loads(apath.read_text(encoding="utf-8"))
        return record, artifact

    record = DB.get_active_model(point_id, kind, horizon, object_id)
    if not record:
        return None, None
    apath = Path(str(record.get("artifact_path") or ""))
    if not apath.is_file():
        return None, None
    try:
        artifact = json.loads(apath.read_text(encoding="utf-8"))
        return record, artifact
    except Exception:
        return None, None


def execute_run(
    run_id: str,
    point_id: str,
    kind: str,
    horizon: str,
    model_id: str | None = None,
) -> dict[str, object]:
    try:
        with DB.connection() as conn:
            run_row = conn.execute("SELECT object_id, model_id FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
        object_id = str(run_row["object_id"]) if run_row and run_row["object_id"] else None
        requested_model_id = model_id or (str(run_row["model_id"]) if run_row and run_row["model_id"] else None)
        limits = capacity_limits(point_id, object_id)
        local_weather, local_weather_meta = resolve_weather_observation_frame(point_id)
        weather_source_label = "NWP + 本地校正"
        linked_weather_point_id: str | None = None
        linked_weather_run_id: str | None = None

        model_record, model_artifact = resolve_model_artifact_for_run(
            point_id, kind, horizon, object_id=object_id, requested_model_id=requested_model_id
        )
        used_model_id: str | None = None
        used_model_name = "Ridge 15分钟基线（在线兜底）"
        model_source = "online_fallback"
        used_artifact_path: str | None = None

        def _predict_with_optional_artifact(
            hist_idx: pd.DataFrame,
            targets: tuple[str, ...],
            fw: pd.DataFrame,
            eff_limits: dict[str, float],
            fallback_cache_key: str,
        ) -> pd.DataFrame:
            nonlocal used_model_id, used_model_name, model_source, used_artifact_path
            if model_record is not None and model_artifact is not None:
                try:
                    loaded_pipe = IntegratedForecastPipeline.from_artifact(
                        hist_idx,
                        model_artifact,
                        targets=targets,
                        capacity_limits=eff_limits,
                    )
                    base_pred = loaded_pipe.predict(horizon, future_weather=fw)
                    strategy = str(
                        model_artifact.get("strategy")
                        or model_record.get("strategy")
                        or model_record.get("model_type")
                        or "hybrid_ridge"
                    )
                    final_pred = apply_strategy_postprocess(base_pred, hist_idx, targets, fw, eff_limits, strategy)
                    used_model_id = str(model_record["model_id"])
                    used_model_name = str(model_record.get("model_name") or MODEL_STRATEGIES.get(strategy, strategy))
                    model_source = "artifact_file"
                    used_artifact_path = str(model_record.get("artifact_path") or "")
                    return final_pred
                except ValueError:
                    # 显式指定模型却无法匹配目标列时直接报错，防止静默误用其他模型
                    if requested_model_id:
                        raise
            return cached_pipeline(hist_idx, targets, eff_limits, fallback_cache_key).predict(horizon, future_weather=fw)

        if kind == "weather":
            fused_train, weather_fusion_meta = load_weather_training_frame(point_id)
            history = fused_train if len(fused_train) >= 64 else load_demo_frame()[["timestamp", *WEATHER_TARGETS]]
            history_indexed = history.set_index("timestamp")
            future_index = make_future_index(forecast_anchor(local_weather if not local_weather.empty else fused_train), horizon)
            future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather)
            predictions = _predict_with_optional_artifact(
                history_indexed, WEATHER_TARGETS, future_weather, {}, f"weather:{point_id}"
            )
            rows = [{"timestamp": index.isoformat(), **{column: float(value) for column, value in row.items()}, "source": "公开NWP(历史+当前+预测) + 本地微气象融合", "quality_score": 0.92} for index, row in predictions.iterrows()]
            weather_source_label = f"NWP({weather_fusion_meta.get('nwp_history_count', 0)}) + 本地微气象({weather_fusion_meta.get('local_obs_count', 0)})"
        else:
            settings = DB.get_settings()
            hc_cfg = settings.get(history_center_config_key(point_id))
            hc_cfg = hc_cfg if isinstance(hc_cfg, dict) else {}
            curtail_policy = str(hc_cfg.get("curtailment_policy") or settings.get("curtailmentCleaningPolicy", "upper_envelope_filter") or "upper_envelope_filter")
            curtail_quantile = float(hc_cfg.get("envelope_quantile") or settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85)
            curtail_ratio = float(hc_cfg.get("drop_ratio") or settings.get("curtailmentDropRatio", 0.45) or 0.45)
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
            predictions = _predict_with_optional_artifact(
                history_indexed, targets, future_weather, limits, f"energy:{point_id}:{object_id}:{kind}:{curtail_policy}"
            )
            rows = [{"timestamp": index.isoformat(), **{column: float(value) for column, value in row.items()}, "pv_available_power_kw": float(row.get("pv_power_kw", 0.0)), "wind_available_power_kw": float(row.get("wind_power_kw", 0.0)), "prediction_basis": f"unknown_curtailment_{curtail_policy}", "source": weather_source_label, "quality_score": 0.90 if quality["adjusted_samples"] or unknown_curtail_meta.get("suspected_total_samples") else 0.86} for index, row in predictions.iterrows()]
        DB.update_run_model(run_id, used_model_id, used_model_name)
        written = DB.save_forecast_rows(run_id, point_id, horizon, rows, kind, used_model_name, weather_source_label)
        return {
            "run_id": run_id,
            "status": "success",
            "rows_written": written,
            "model_id": used_model_id,
            "model_name": used_model_name,
            "model_source": model_source,
            "artifact_path": used_artifact_path,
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
            elif parsed.path == "/api/rtdb/catalog":
                db_key = query.get("db", [None])[0]
                self.json_response(DB.rtdb_catalog(db_key))
            elif parsed.path == "/api/rtdb/table":
                db_key = query.get("db", ["renewgen"])[0]
                table_name = query.get("table", [None])[0]
                if not table_name:
                    raise ValueError("table query parameter is required")
                reserved = {"db", "table", "limit", "offset", "order_by", "columns"}
                filters = {k: v[0] for k, v in query.items() if k not in reserved and v}
                cols_raw = query.get("columns", [None])[0]
                columns = [c.strip() for c in cols_raw.split(",") if c.strip()] if cols_raw else None
                self.json_response(
                    DB.rtdb_read(
                        db_key,
                        table_name,
                        filters=filters or None,
                        columns=columns,
                        order_by=query.get("order_by", [None])[0],
                        limit=int(query.get("limit", [200])[0]),
                        offset=int(query.get("offset", [0])[0]),
                    )
                )
            elif parsed.path == "/api/points":
                self.json_response({"points": DB.list_points(
                    domain=query.get("domain", [None])[0],
                    scope_level=query.get("scope_level", [None])[0],
                )})
            elif parsed.path == "/api/model-devices":
                dom = query.get("domain", [None])[0]
                self.json_response(load_model_devices(domain=dom))
            elif parsed.path == "/api/samp-points":
                self.json_response(load_samp_points())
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
                settings = DB.get_settings()
                weights = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else {}
                api_keys = settings.get("nwpApiKeys") if isinstance(settings.get("nwpApiKeys"), dict) else {}
                with DB.connection() as conn:
                    counts = {
                        str(r["source_id"]): int(r["cnt"])
                        for r in conn.execute("SELECT source_id, COUNT(*) AS cnt FROM nwp_forecasts GROUP BY source_id").fetchall()
                    }
                def_weights = {"openmeteo-icon": 0.35, "visual-crossing": 0.20, "solcast-solar": 0.25, "meteoblue-nems": 0.20, "noaa-gfs": 0.15}
                enriched = []
                for s in DB.list_nwp_sources():
                    sid = str(s["source_id"])
                    enriched.append({
                        **s,
                        "weight": round(float(weights.get(sid, def_weights.get(sid, 0.2))), 3),
                        "requires_key": sid in {"visual-crossing", "solcast-solar", "meteoblue-nems"},
                        "has_api_key": bool(str(api_keys.get(sid) or "").strip()),
                        "cached_rows": counts.get(sid, 0),
                    })
                self.json_response({"sources": enriched})
            elif parsed.path == "/api/nwp-compare":
                cache_key = f"nwpcmp:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_nwp_compare_payload(
                        point_id=query.get("point_id", ["P008"])[0],
                        horizon=query.get("horizon", ["day_ahead"])[0],
                        metric=query.get("metric", ["wind_speed_mps"])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/micro-weather":
                cache_key = f"mw:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_micro_weather_payload(
                        point_id=query.get("point_id", ["P008"])[0],
                        horizon=query.get("horizon", ["day_ahead"])[0],
                        metric=query.get("metric", ["wind_speed_mps"])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/history-center":
                cache_key = f"hc:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_history_center_payload(
                        point_id=query.get("point_id", ["P001"])[0],
                        horizon=query.get("horizon", ["day_ahead"])[0],
                        metric=query.get("metric", ["renewable_power_kw"])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/daily-dashboard":
                cache_key = f"dd:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_daily_dashboard_payload(
                        point_id=query.get("point_id", ["P001"])[0],
                        day=query.get("day", ["today"])[0],
                        target_date=query.get("date", [None])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/period-stats":
                cache_key = f"ps:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_period_stats_payload(
                        point_id=query.get("point_id", ["P001"])[0],
                        granularity=query.get("granularity", ["day"])[0],
                        target=query.get("target", [None])[0],
                        metric=query.get("metric", ["renewable_power_kw"])[0],
                        horizon=query.get("horizon", ["day_ahead"])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
            elif parsed.path == "/api/stats-overview":
                cache_key = f"sov:{parsed.query}"
                cached_payload = _HOT_CACHE.get(cache_key)
                if cached_payload is None:
                    cached_payload = build_stats_overview_payload(
                        point_id=query.get("point_id", ["P001"])[0],
                        metric=query.get("metric", ["renewable_power_kw"])[0],
                        horizon=query.get("horizon", ["day_ahead"])[0],
                    )
                    _HOT_CACHE.set(cache_key, cached_payload)
                self.json_response(cached_payload)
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
                safe_settings = dict(DB.get_settings())
                if isinstance(safe_settings.get("nwpApiKeys"), dict):
                    safe_settings["nwpApiKeyStatus"] = {k: bool(str(v).strip()) for k, v in safe_settings["nwpApiKeys"].items()}
                    safe_settings.pop("nwpApiKeys", None)
                self.json_response({"settings": safe_settings})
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
                    target_date=query.get("date", [None])[0],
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
                target_date = str(payload.get("target_date") or "").strip()[:10] or None
                is_read_only = not payload.get("save_weights") and not payload.get("publish_ensemble")
                cache_key = f"ens:{point_id}:{horizon}:{domain}:{object_id}:{strategies}:{weights}:{target_date}"
                result = _HOT_CACHE.get(cache_key) if is_read_only else None
                if result is None:
                    result = compare_and_ensemble_models(point_id, horizon, domain, object_id, strategies, weights, target_date=target_date)
                    if is_read_only:
                        _HOT_CACHE.set(cache_key, result)
                if payload.get("save_weights") and isinstance(result.get("weights"), dict) and result["weights"]:
                    DB.save_ensemble_weights(point_id, horizon, domain, result["weights"])
                    DB.save_settings({ensemble_weight_key(point_id, horizon, domain): result["weights"]})
                    _HOT_CACHE.invalidate()
                if payload.get("publish_ensemble"):
                    if not result.get("has_data") or not result.get("ensemble", {}).get("series"):
                        raise ValueError("数据库暂无该时段有效对比数据，无法发布加权集成")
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

                requested_model_id = str(payload.get("model_id") or "").strip() or None
                if requested_model_id and DB.get_model(requested_model_id) is None:
                    raise ValueError(f"unknown model_id: {requested_model_id}")

                def run_one(spec: tuple[str, str]) -> dict[str, object]:
                    point_id, object_id = spec
                    run_id = new_id("FC")
                    DB.create_run(run_id, point_id, kind, horizon, trigger, scheduled_at, object_id, model_id=requested_model_id)
                    if scheduled_at and parse_dt(scheduled_at) > now_dt():
                        return {"run_id": run_id, "object_id": object_id, "model_id": requested_model_id, "status": "accepted"}
                    result = execute_run(run_id, point_id, kind, horizon, model_id=requested_model_id)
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
            elif parsed.path == "/api/models/activate":
                mid = str(payload.get("model_id") or "").strip()
                if not mid:
                    raise ValueError("model_id is required")
                activated = DB.activate_model(mid)
                self.json_response({"status": "activated", "model": activated})
            elif parsed.path == "/api/evaluate":
                self.json_response(evaluate_run(str(payload["run_id"])))
            elif parsed.path == "/api/schedules":
                schedule = dict(payload); schedule.setdefault("schedule_id", new_id("SCH")); schedule.setdefault("point_ids", ["P001"]); schedule.setdefault("forecast_kind", "combined"); schedule.setdefault("horizon", "day_ahead"); schedule.setdefault("cadence_minutes", 1440); schedule.setdefault("enabled", True); schedule.setdefault("next_run_at", now_iso()); DB.upsert_schedule(schedule); self.json_response({"status": "saved", "schedule": next(item for item in DB.list_schedules() if item["schedule_id"] == schedule["schedule_id"])})
            elif parsed.path == "/api/nwp-sources":
                source = dict(payload); source.setdefault("source_id", new_id("NWP")); DB.upsert_nwp_source(source); self.json_response({"status": "saved", "sources": DB.list_nwp_sources()})
            elif parsed.path == "/api/nwp-fetch":
                self.json_response(
                    fetch_multi_source_nwp_now(
                        point_id=str(payload.get("point_id") or "P008"),
                        horizon=str(payload.get("horizon") or "day_ahead"),
                        mode=str(payload.get("mode") or "forecast"),
                        source_ids=payload.get("source_ids") if isinstance(payload.get("source_ids"), list) else None,
                    )
                )
            elif parsed.path == "/api/micro-weather/config":
                pid = str(payload.get("point_id") or "P008").strip()
                cfg = {**default_micro_weather_config(pid), **{k: v for k, v in payload.items() if k not in ("retrain", "horizon")}}
                cfg["point_id"] = pid
                DB.save_settings({micro_weather_config_key(pid): cfg})
                # 同步写入单点三尺度模型映射，保持预测点定义与本地微气象配置中心一致
                h_map = {
                    "week_ahead": str(cfg.get("week_ahead_strategy") or "hybrid_ridge"),
                    "day_ahead": str(cfg.get("day_ahead_strategy") or "nonlinear_boost"),
                    "ultrashort": str(cfg.get("intraday_strategy") or "hybrid_ridge"),
                }
                DB.save_settings({f"pointModels.{pid}": h_map})
                retrain_res = None
                if payload.get("retrain"):
                    retrain_h = str(payload.get("horizon") or "day_ahead")
                    strat = h_map.get(retrain_h, "hybrid_ridge")
                    if strat == "weighted_ensemble":
                        strat = "hybrid_ridge"
                    retrain_res = train_model(pid, "weather", retrain_h, "offline", strategy=strat)
                self.json_response({"status": "saved", "config": cfg, "retrain": retrain_res})
            elif parsed.path == "/api/history-center/config":
                pid = str(payload.get("point_id") or "P001").strip()
                cfg = {**default_history_center_config(pid), **{k: v for k, v in payload.items() if k not in ("retrain", "horizon")}}
                cfg["point_id"] = pid
                DB.save_settings({
                    history_center_config_key(pid): cfg,
                    "curtailmentCleaningPolicy": str(cfg.get("curtailment_policy") or "upper_envelope_filter"),
                    "curtailmentEnvelopeQuantile": float(cfg.get("envelope_quantile") or 0.85),
                    "curtailmentDropRatio": float(cfg.get("drop_ratio") or 0.45),
                    f"pointModels.{pid}": {
                        "week_ahead": str(cfg.get("week_ahead_strategy") or "hybrid_ridge"),
                        "day_ahead": str(cfg.get("day_ahead_strategy") or "nonlinear_boost"),
                        "ultrashort": str(cfg.get("intraday_strategy") or "hybrid_ridge"),
                    },
                })
                retrain_res = None
                if payload.get("retrain"):
                    retrain_h = str(payload.get("horizon") or "day_ahead")
                    strat = str(cfg.get("day_ahead_strategy") or "hybrid_ridge")
                    if strat == "weighted_ensemble":
                        strat = "hybrid_ridge"
                    retrain_res = train_model(pid, "energy", retrain_h, "offline", int(cfg.get("lookback_steps") or 672), strategy=strat)
                self.json_response({"status": "saved", "config": cfg, "retrain": retrain_res})
            elif parsed.path == "/api/tasks":
                task = dict(payload); task.setdefault("task_id", new_id("TASK")); DB.upsert_task(task); self.json_response({"status": "saved", "task": next(item for item in DB.list_tasks() if item["task_id"] == task["task_id"])})
            elif parsed.path == "/api/settings":
                update_payload = dict(payload)
                if isinstance(update_payload.get("nwpApiKeys"), dict):
                    existing_keys = DB.get_settings().get("nwpApiKeys")
                    merged_keys = dict(existing_keys) if isinstance(existing_keys, dict) else {}
                    for k, v in update_payload["nwpApiKeys"].items():
                        val_str = str(v or "").strip()
                        if val_str:
                            merged_keys[str(k)] = val_str
                    update_payload["nwpApiKeys"] = merged_keys
                DB.save_settings(update_payload)
                safe_settings = dict(DB.get_settings())
                if isinstance(safe_settings.get("nwpApiKeys"), dict):
                    safe_settings["nwpApiKeyStatus"] = {k: bool(str(v).strip()) for k, v in safe_settings["nwpApiKeys"].items()}
                    safe_settings.pop("nwpApiKeys", None)
                self.json_response({"status": "saved", "settings": safe_settings})
            elif parsed.path == "/api/points":
                point = point_payload(payload)
                existing_ids = {str(item["id"]).upper(): str(item["id"]) for item in DB.list_points()}
                pid_upper = str(point["id"]).upper()
                if payload.get("create_only") and pid_upper in existing_ids:
                    self.json_response({"error": f"点位编号 {existing_ids[pid_upper]} 全网已存在，不可重复"}, 409)
                    return
                if payload.get("update_only") and pid_upper not in existing_ids:
                    self.json_response({"error": f"点位编号 {point['id']} 不存在，编辑时不可修改点位编号"}, 404)
                    return
                DB.upsert_point(point)
                self.json_response({"status": "saved", "point": next(item for item in DB.list_points() if item["id"] == point["id"])})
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
            elif parsed.path == "/api/rtdb/table":
                db_key = str(payload.get("db") or "renewgen").strip()
                table_name = str(payload.get("table") or "").strip()
                if not table_name:
                    raise ValueError("table is required")
                action = str(payload.get("action") or "upsert").strip().lower()
                rows_in = payload.get("rows")
                if not isinstance(rows_in, list):
                    rows_in = [payload["row"]] if isinstance(payload.get("row"), dict) else []
                if action == "delete":
                    keys_in = payload.get("keys") if isinstance(payload.get("keys"), list) else rows_in
                    deleted = DB.rtdb_delete(db_key, table_name, keys_in)
                    self.json_response({"status": "deleted", "db": db_key, "table": table_name, "rows_deleted": deleted})
                elif action == "upsert":
                    written = DB.rtdb_upsert(db_key, table_name, rows_in)
                    self.json_response({"status": "saved", "db": db_key, "table": table_name, "rows_written": written})
                else:
                    raise ValueError(f"unsupported rtdb action: {action}")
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
            elif parsed.path.startswith("/api/models/"):
                mid = urllib.parse.unquote(parsed.path.removeprefix("/api/models/")).strip("/")
                removed = DB.delete_model(mid)
                if not removed:
                    self.json_response({"error": f"unknown model_id: {mid}"}, 404); return
                apath_raw = str(removed.get("artifact_path") or "").strip()
                if apath_raw:
                    try:
                        apath = Path(apath_raw).resolve()
                        if str(apath).startswith(str(MODEL_DIR.resolve())) and apath.is_file():
                            apath.unlink()
                    except Exception:
                        pass
                self.json_response({"status": "deleted", "model_id": mid})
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
            candidate = (WEB / "portal" / "index.html").resolve()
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
