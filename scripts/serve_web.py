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

from forecast_pipeline import config as app_config  # noqa: E402
from forecast_pipeline.cache import PipelineCache  # noqa: E402
from forecast_pipeline.model import polar_season_phase  # noqa: E402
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
    TARGET_NORM_SCALE,
    WEATHER_TARGETS,
    apply_quantile_bands,
    calibrate_residual_quantiles,
    default_history_center_config,
    default_micro_weather_config,
    enrich_dispatch_rows,
    history_center_config_key,
    metric_values,
    micro_weather_config_key,
    quantile_coverage_metrics,
    resolve_domain_kind,
    resolve_horizons,
    summarize_dispatch_series,
)

DB: ForecastDB | None = None


def init_database(db: ForecastDB | None = None) -> ForecastDB:
    """按当前运行配置初始化三库仓储并装载默认种子数据。"""
    global DB
    close_ai_harness()
    close_mcp_bridge()
    if DB is not None and DB is not db:
        DB.close()
    DB = db if db is not None else ForecastDB()
    DB.initialize()
    DB.seed_defaults()
    seed_from_demo_csv(DB, DATA)
    seed_multi_source_nwp_forecasts(DB, DATA)
    _ensure_runtime_logger()
    return DB


def _ensure_runtime_logger():
    """初始化并返回按天存储、默认 90 天清理的 Forecast 运行日志器。"""
    from forecast_pipeline.runtime_log import configure_runtime_logger, get_runtime_logger
    db_path = getattr(DB, "renewgen_path", None) or getattr(DB, "db_path", None)
    log_dir = (Path(str(db_path)).resolve().parent / "logs") if db_path else (ROOT / "logs")
    cur = get_runtime_logger()
    if cur is not None and cur.log_dir == log_dir.resolve():
        return cur
    return configure_runtime_logger(log_dir, module="forecast", env_prefix="FORECAST")

TRIGGERS = {"manual", "scheduled", "api", "seed"}
SPA_PREFIXES = ("/screen", "/dashboard", "/home", "/system", "/data-sources", "/points", "/training", "/launch", "/realtime-monitor", "/stats", "/evaluation", "/settings", "/logs", "/week-ahead", "/day-ahead", "/intraday")


class _RuntimeProxy:
    """将模块命名空间代理给 AnalyticsService，兼容 spec_from_file_location 隔离加载。"""

    def __init__(self, ns: dict[str, object]) -> None:
        self._ns = ns

    def __getattr__(self, name: str) -> object:
        return self._ns[name]


_ANALYTICS = AnalyticsService(_RuntimeProxy(globals()))

MCP_PATHS = {"/mcp", "/api/mcp"}
_MCP_BRIDGE = None
_MCP_BRIDGE_LOCK = threading.Lock()


def get_mcp_bridge():
    """懒初始化官方 MCP Python SDK Streamable HTTP 桥接器，共享当前实例的 DB 与缓存。"""
    global _MCP_BRIDGE
    if _MCP_BRIDGE is not None:
        return _MCP_BRIDGE
    with _MCP_BRIDGE_LOCK:
        if _MCP_BRIDGE is None:
            from forecast_pipeline.mcp_server import StreamableHTTPBridge

            bridge = StreamableHTTPBridge(
                service=_RuntimeProxy(globals()),
                stateless_http=True,
                json_response=True,
            )
            bridge.start()
            _MCP_BRIDGE = bridge
    return _MCP_BRIDGE


def close_mcp_bridge() -> None:
    """释放后台 MCP ASGI 事件循环与会话管理器资源。"""
    global _MCP_BRIDGE
    with _MCP_BRIDGE_LOCK:
        bridge = _MCP_BRIDGE
        _MCP_BRIDGE = None
    if bridge is not None:
        bridge.close()


_AI_HARNESS = None
_AI_HARNESS_LOCK = threading.Lock()


def get_ai_harness():
    """懒初始化 DeepSeek + Agent Harness 实例，与当前 Web 服务共享数据库与 MCP 工具集。"""
    global _AI_HARNESS
    if _AI_HARNESS is not None:
        return _AI_HARNESS
    with _AI_HARNESS_LOCK:
        if _AI_HARNESS is None:
            from forecast_pipeline.ai_harness import ForecastAIHarness

            _AI_HARNESS = ForecastAIHarness(service=_RuntimeProxy(globals()))
    return _AI_HARNESS


def close_ai_harness() -> None:
    """释放 AI Harness 共享 HTTP 连接池与独立历史分库连接。"""
    global _AI_HARNESS
    with _AI_HARNESS_LOCK:
        inst = _AI_HARNESS
        _AI_HARNESS = None
    if inst is not None:
        inst.close()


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


def _select_contiguous_weather_segment(
    frame: pd.DataFrame,
    max_gap_days: int = 7,
    target_date: str | None = None,
) -> pd.DataFrame:
    """切分存在跨周/跨年断层的气象序列，若指定 target_date 则匹配其所在连续段，否则选取最新且样本充足的连续片段。"""
    if frame.empty or len(frame) < 2 or "timestamp" not in frame.columns:
        return frame
    df = frame.sort_values("timestamp").drop_duplicates("timestamp", keep="last").reset_index(drop=True)
    ts = pd.to_datetime(df["timestamp"], utc=True, format="ISO8601")
    gaps = ts.diff() > pd.Timedelta(days=max_gap_days)
    if not bool(gaps.any()):
        return df
    seg_ids = gaps.cumsum()
    segments = [grp.reset_index(drop=True) for _, grp in df.groupby(seg_ids, sort=True)]
    if target_date and len(target_date) >= 10:
        d_start = pd.Timestamp(f"{target_date[:10]}T00:00:00Z")
        d_end = d_start + pd.Timedelta(days=1)
        for seg in segments:
            s_ts = pd.to_datetime(seg["timestamp"], utc=True, format="ISO8601")
            if bool(((s_ts >= d_start) & (s_ts < d_end)).any()):
                return seg
    # 优先选取最新且样本量 >= 64 的连续段；若均不足 64，选样本最多且最新的段
    viable = [seg for seg in segments if len(seg) >= 64]
    if viable:
        return viable[-1]
    return max(segments, key=lambda s: (len(s), s["timestamp"].iloc[-1]))


def _load_point_nwp_frame(point_id: str | None, limit: int = 3000) -> pd.DataFrame:
    """加载指定点位（含绑定/默认气象站回退）的多源加权融合历史 NWP 序列。"""
    if not point_id:
        return pd.DataFrame(columns=["timestamp", *WEATHER_TARGETS])
    rows = DB.list_nwp_forecasts(point_id=point_id, limit=limit)
    if not rows:
        pt = point_record(point_id)
        ref = str(pt.get("weather_point_id") or "").strip() if pt else ""
        if ref and ref != point_id:
            rows = DB.list_nwp_forecasts(point_id=ref, limit=limit)
    if not rows:
        return pd.DataFrame(columns=["timestamp", *WEATHER_TARGETS])
    nwp = pd.DataFrame(rows)
    if "target_time_utc" not in nwp.columns:
        return pd.DataFrame(columns=["timestamp", *WEATHER_TARGETS])
    nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True, format="ISO8601")
    nwp = nwp.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates(["timestamp", "source_id"], keep="last")
    for col in WEATHER_TARGETS:
        nwp[col] = pd.to_numeric(nwp[col], errors="coerce")
    agg = nwp.groupby("timestamp", as_index=False)[list(WEATHER_TARGETS)].mean()
    return agg.dropna(subset=list(WEATHER_TARGETS)).sort_values("timestamp").reset_index(drop=True)


def build_weather_exog_frame(
    target_indexed: pd.DataFrame,
    nwp_df: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """为气象目标构造严格无目标泄露的外生气象输入（优先对齐同刻 NWP，缺口使用滞后 1 步观测）。"""
    idx = target_indexed.index
    exog = pd.DataFrame(index=idx, columns=list(WEATHER_TARGETS), dtype=float)
    if nwp_df is not None and not nwp_df.empty:
        nwp_idx = nwp_df.copy()
        if "timestamp" in nwp_idx.columns:
            nwp_idx["timestamp"] = pd.to_datetime(nwp_idx["timestamp"], utc=True, format="ISO8601")
            nwp_idx = nwp_idx.drop_duplicates("timestamp", keep="last").set_index("timestamp")
        nwp_aligned = nwp_idx.reindex(idx)
        for col in WEATHER_TARGETS:
            if col in nwp_aligned.columns:
                exog[col] = pd.to_numeric(nwp_aligned[col], errors="coerce")
    # 缺失 NWP 对齐点严格使用上一时刻（shift(1)）历史值，严禁回填同刻真值导致目标泄露
    for col in WEATHER_TARGETS:
        if exog[col].isna().any() and col in target_indexed.columns:
            lagged = pd.to_numeric(target_indexed[col], errors="coerce").shift(1)
            exog[col] = exog[col].fillna(lagged).bfill().ffill().fillna(0.0)
    return exog


def build_weather_val_exog(
    train_indexed: pd.DataFrame,
    val_indexed: pd.DataFrame,
    nwp_df: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """为气象验证期构造严格无泄露的外生气象输入（优先使用验证期 NWP 预报，否则按训练集日周期气候态外推）。"""
    idx = val_indexed.index
    exog = pd.DataFrame(index=idx, columns=list(WEATHER_TARGETS), dtype=float)
    if nwp_df is not None and not nwp_df.empty:
        nwp_idx = nwp_df.copy()
        if "timestamp" in nwp_idx.columns:
            nwp_idx["timestamp"] = pd.to_datetime(nwp_idx["timestamp"], utc=True, format="ISO8601")
            nwp_idx = nwp_idx.drop_duplicates("timestamp", keep="last").set_index("timestamp")
        nwp_aligned = nwp_idx.reindex(idx)
        for col in WEATHER_TARGETS:
            if col in nwp_aligned.columns:
                exog[col] = pd.to_numeric(nwp_aligned[col], errors="coerce")

    if exog.isna().any().any():
        # 对无 NWP 覆盖的验证点，使用训练集各 15min 槽位均值 + 训练集末值指数衰减构造无泄露外生气象基准
        tr = train_indexed.copy()
        tr_slots = tr.index.hour * 4 + tr.index.minute // 15
        val_slots = idx.hour * 4 + idx.minute // 15
        decay = np.exp(-np.arange(len(idx), dtype=float) / 16.0)
        for col in WEATHER_TARGETS:
            if not exog[col].isna().any():
                continue
            s_tr = pd.to_numeric(tr[col], errors="coerce").dropna() if col in tr.columns else pd.Series(dtype=float)
            if s_tr.empty:
                exog[col] = exog[col].fillna(0.0)
                continue
            slot_mean = s_tr.groupby(tr_slots[: len(s_tr)] if len(s_tr) == len(tr) else tr.loc[s_tr.index].index.hour * 4 + tr.loc[s_tr.index].index.minute // 15).mean()
            overall_mean = float(s_tr.mean())
            last_val = float(s_tr.iloc[-1])
            clim = pd.Series([float(slot_mean.get(sl, overall_mean)) for sl in val_slots], index=idx, dtype=float)
            fallback = pd.Series(decay * last_val + (1.0 - decay) * clim.to_numpy(dtype=float), index=idx, dtype=float)
            if col in ("wind_speed_mps", "solar_radiation_wm2"):
                fallback = fallback.clip(lower=0.0)
            exog[col] = exog[col].fillna(fallback)
    return exog


def _parse_optional_bool(value: object) -> bool | None:
    """解析可选布尔参数：None / '' / 'auto' 返回 None（跟随配置），否则返回明确布尔值。"""
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    s = str(value).strip().lower()
    if s in {"", "auto", "default", "null", "none"}:
        return None
    if s in {"1", "true", "yes", "on", "enabled"}:
        return True
    if s in {"0", "false", "no", "off", "disabled", "nwp_only"}:
        return False
    return None


def is_local_weather_calibration_enabled(
    point_id: str | None,
    explicit_override: bool | None = None,
) -> bool:
    """判断指定预测点是否启用本地微气象历史校准（优先级：单次请求覆写 > 单点微气象配置 > 全局设置 > 默认启用）。"""
    if explicit_override is not None:
        return bool(explicit_override)
    settings = DB.get_settings()
    if point_id:
        mw_cfg = settings.get(micro_weather_config_key(point_id))
        if isinstance(mw_cfg, dict):
            if "enable_local_calibration" in mw_cfg and mw_cfg["enable_local_calibration"] is not None:
                parsed = _parse_optional_bool(mw_cfg["enable_local_calibration"])
                if parsed is not None:
                    return parsed
            fm = str(mw_cfg.get("fusion_method") or "").strip().lower()
            if fm in {"nwp_only", "none", "disabled", "off"}:
                return False
            if fm in {"rolling_bias_correction", "mos", "enabled"}:
                return True
    global_flag = _parse_optional_bool(settings.get("localWeatherCalibration"))
    if global_flag is not None:
        return global_flag
    return True


def load_weather_training_frame(
    point_id: str | None,
    target_date: str | None = None,
    use_local_weather: bool | None = None,
) -> tuple[pd.DataFrame, dict[str, object]]:
    """融合公开 NWP 与（可选的）本地微气象观测，构建连续无断层的气象训练样本。"""
    cal_enabled = is_local_weather_calibration_enabled(point_id, use_local_weather)
    if cal_enabled:
        local, local_meta = resolve_weather_observation_frame(point_id)
    else:
        local = pd.DataFrame()
        local_meta = {
            "requested_point_id": point_id,
            "source_point_ids": [],
            "inherited_from": None,
            "obs_count": 0,
        }
    nwp = _load_point_nwp_frame(point_id, limit=3000)
    nwp_count = len(nwp)

    overlap_count = 0
    mean_bias: dict[str, float | None] = {col: None for col in WEATHER_TARGETS}
    if not local.empty and not nwp.empty:
        merged = local[["timestamp", *WEATHER_TARGETS]].merge(nwp, on="timestamp", how="inner", suffixes=("_local", "_nwp"))
        overlap_count = len(merged)
        if overlap_count > 0:
            for col in WEATHER_TARGETS:
                mean_bias[col] = round(float((merged[f"{col}_local"] - merged[f"{col}_nwp"]).mean()), 3)
        local_idx = local.set_index("timestamp")[list(WEATHER_TARGETS)]
        nwp_idx = nwp.set_index("timestamp")[list(WEATHER_TARGETS)]
        local_is_recent = abs((nwp_idx.index.max() - local_idx.index.max()).total_seconds()) <= 14 * 86400
        if len(local) >= 64 and local_is_recent and not target_date:
            # 启用微气象校准且近期本地观测充足时，训练目标严格限定在本地实测观测序列，避免未来无实测的 NWP 稀释偏差学习
            combined = local_idx.sort_index().reset_index()
        else:
            combined = local_idx.combine_first(nwp_idx).sort_index().reset_index()
    elif not local.empty:
        combined = local[["timestamp", *WEATHER_TARGETS]].copy()
    elif not nwp.empty:
        combined = nwp[["timestamp", *WEATHER_TARGETS]].copy()
    else:
        combined = pd.DataFrame()

    # 切分跨年/跨周大断层，保留目标日所在（或最新且样本充足的）连续气象序列
    if not combined.empty:
        combined = _select_contiguous_weather_segment(combined, max_gap_days=7, target_date=target_date)

    meta = {
        "local_calibration_enabled": cal_enabled,
        "local_obs_count": int(len(local)),
        "local_weather_sources": local_meta.get("source_point_ids", []),
        "inherited_weather_point": local_meta.get("inherited_from"),
        "nwp_history_count": int(nwp_count),
        "overlap_count": int(overlap_count),
        "nwp_bias_vs_local": mean_bias,
        "segment_samples": int(len(combined)),
        "fusion_mode": "public_nwp_plus_local_micro_weather" if (cal_enabled and len(local) > 0) else "nwp_only",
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
    """解析指定预测点/对象的物理出力与负荷上限约束（包含 pv/wind/load 三类容量）。"""
    point = point_record(point_id) if point_id else None
    if not point:
        return {}
    pv = float(point.get("pv", 0) or 0)
    wind = float(point.get("wind", 0) or 0)
    load_cap = float(point.get("load_capacity_kw", 0) or 0)
    # 仅当调用方显式指定了特定预测对象（且与点位主编号不同）时，才按对象技术类型覆写点位容量；
    # 避免未指定对象时被历史种子对象（如 OBJ-GRID）压缩 forecast_points 中的最新装机。
    obj = object_record(object_id, None) if object_id and str(object_id) != str(point_id) else None
    if obj:
        technology = str(obj.get("technology") or "mixed")
        capacity = float(obj.get("capacity_kw", 0) or 0)
        if technology == "pv" and capacity > 0:
            pv, wind, load_cap = capacity, 0.0, 0.0
        elif technology == "wind" and capacity > 0:
            pv, wind, load_cap = 0.0, capacity, 0.0
        elif technology == "load" and capacity > 0:
            pv, wind, load_cap = 0.0, 0.0, capacity
        elif capacity > 0 and technology == "mixed" and (pv + wind) > 0:
            # 仅当对象容量与点位装机同源或为子单元拆分时按比例折算
            if str(obj.get("object_type") or "") != "grid":
                scale = capacity / max(pv + wind, 1.0)
                pv, wind = pv * scale, wind * scale
    limits: dict[str, float] = {}
    if pv > 0:
        limits["pv_power_kw"] = pv
    if wind > 0:
        limits["wind_power_kw"] = wind
    if load_cap > 0:
        limits["load_kw"] = load_cap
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


def normalize_effective_domain(point_id: str | None, target_kind: str, requested_domain: str | None = None) -> str:
    """解析模型训练与推理归属的专业域（weather / renewable / load / ''），用于混合点分域隔离。"""
    req = str(requested_domain or "").strip().lower()
    if req in {"weather", "renewable", "load"}:
        return req
    if target_kind == "weather":
        return "weather"
    pt = point_record(point_id) if point_id else None
    if pt:
        pt_dom = str(pt.get("domain") or "").strip().lower()
        if pt_dom in {"weather", "renewable", "load"}:
            return pt_dom
    return ""


def resolve_energy_targets(
    point_id: str | None,
    frame: pd.DataFrame,
    domain: str | None = None,
    object_id: str | None = None,
    minimum_samples: int = 32,
) -> tuple[str, ...]:
    """按点位专业域、装机配置与对象技术类型严格筛选能量预测目标列，杜绝跨库串写。"""
    available = energy_targets_for(frame, minimum_samples=minimum_samples)
    pt = point_record(point_id) if point_id else None
    obj = object_record(object_id, None) if object_id and str(object_id) != str(point_id) else None
    dom = str(domain or "").strip().lower()
    pt_dom = str(pt.get("domain") or "").strip().lower() if pt else ""
    obj_tech = str(obj.get("technology") or "").strip().lower() if obj else ""

    if dom == "load" or pt_dom == "load" or obj_tech == "load":
        return ("load_kw",) if "load_kw" in available else ("load_kw",)

    if obj_tech == "pv":
        return ("pv_power_kw",)
    if obj_tech == "wind":
        return ("wind_power_kw",)

    if dom == "renewable" or pt_dom == "renewable":
        pv_cap = float(pt.get("pv", 0) or 0) if pt else 0.0
        wind_cap = float(pt.get("wind", 0) or 0) if pt else 0.0
        selected: list[str] = []
        if pv_cap > 0 and "pv_power_kw" in available:
            selected.append("pv_power_kw")
        if wind_cap > 0 and "wind_power_kw" in available:
            selected.append("wind_power_kw")
        if not selected:
            selected = [c for c in ("pv_power_kw", "wind_power_kw") if c in available]
        return tuple(selected) or ("pv_power_kw", "wind_power_kw")

    # 混合点位（如 P001）且未限定单域时，仅保留装机 > 0 且样本充足的目标列
    if pt:
        selected = []
        if float(pt.get("pv", 0) or 0) > 0 and "pv_power_kw" in available:
            selected.append("pv_power_kw")
        if float(pt.get("wind", 0) or 0) > 0 and "wind_power_kw" in available:
            selected.append("wind_power_kw")
        if float(pt.get("load_capacity_kw", 0) or 0) > 0 and "load_kw" in available:
            selected.append("load_kw")
        if selected:
            return tuple(selected)
    return available


def scale_demo_frame_for_point(
    demo_df: pd.DataFrame,
    point_id: str | None,
    object_id: str | None = None,
) -> pd.DataFrame:
    """无实测点位冷启动回退演示基线时，按目标点位装机/额定负荷做物理比例缩放与无关列归零。"""
    if demo_df.empty or not point_id:
        return demo_df
    pt = point_record(point_id)
    if not pt:
        return demo_df
    scaled = demo_df.copy()
    limits = capacity_limits(point_id, object_id)
    # 基准演示数据参考容量（P001 初始全网基准）
    pv_cap = float(limits.get("pv_power_kw", 0.0))
    wind_cap = float(limits.get("wind_power_kw", 0.0))
    load_cap = float(limits.get("load_kw", 0.0))

    if "pv_power_kw" in scaled.columns:
        if pv_cap <= 0:
            scaled["pv_power_kw"] = 0.0
        else:
            src_max = float(pd.to_numeric(scaled["pv_power_kw"], errors="coerce").max() or 0.0)
            if src_max > pv_cap:
                scaled["pv_power_kw"] = pd.to_numeric(scaled["pv_power_kw"], errors="coerce").fillna(0.0) * (pv_cap / max(src_max, 1e-6))
    if "wind_power_kw" in scaled.columns:
        if wind_cap <= 0:
            scaled["wind_power_kw"] = 0.0
        else:
            src_max = float(pd.to_numeric(scaled["wind_power_kw"], errors="coerce").max() or 0.0)
            if src_max > wind_cap:
                scaled["wind_power_kw"] = pd.to_numeric(scaled["wind_power_kw"], errors="coerce").fillna(0.0) * (wind_cap / max(src_max, 1e-6))
    if "load_kw" in scaled.columns:
        if load_cap <= 0:
            scaled["load_kw"] = 0.0
        else:
            # 演示负荷基准峰值约 72~150 kW（对应全网 260 kW），按目标负荷容量等比缩放并限幅
            ratio = load_cap / 260.0
            scaled["load_kw"] = (pd.to_numeric(scaled["load_kw"], errors="coerce").fillna(0.0) * ratio).clip(0.0, load_cap)
    return scaled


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


def weather_forecast_anchor(local_weather: pd.DataFrame | None = None) -> pd.Timestamp:
    """气象起报锚点：若本地观测在 48 小时内则紧接最新实测起报；否则以当前 UTC 15 分钟整点起报，避免锁死陈旧历史。"""
    now_bucket = pd.Timestamp(now_dt()).floor("15min")
    if local_weather is not None and not local_weather.empty and "timestamp" in local_weather.columns:
        latest = pd.Timestamp(local_weather["timestamp"].max())
        if latest.tzinfo is None:
            latest = latest.tz_localize("UTC")
        latest = latest.tz_convert("UTC")
        if abs((now_bucket - latest).total_seconds()) <= 48 * 3600:
            return latest
    return now_bucket


def energy_forecast_anchor(frame: pd.DataFrame | None = None) -> pd.Timestamp:
    """新能源/负荷起报锚点：近期（48h 内）有实测则紧接最新实测起报，否则切至当前 UTC 15 分钟整点以实时对齐绑定气象预报。"""
    return weather_forecast_anchor(frame)


_NWP_OUTLIER_FLOOR: dict[str, float] = {
    "wind_speed_mps": 1.5,
    "temperature_c": 2.0,
    "solar_radiation_wm2": 60.0,
}

_DEFAULT_NWP_WEIGHTS: dict[str, float] = {
    "openmeteo-icon": 0.35,
    "visual-crossing": 0.20,
    "solcast-solar": 0.25,
    "meteoblue-nems": 0.20,
    "noaa-gfs": 0.15,
}


def resolve_nwp_metric_weights(point_id: str | None = None) -> dict[str, dict[str, float]]:
    """按「单点分要素权重 -> 全局分要素权重 -> 全局扁平权重 -> 默认先验」解析三要素各自的多源权重表。"""
    settings = DB.get_settings()
    base = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else _DEFAULT_NWP_WEIGHTS
    pt_wm = settings.get(f"nwpWeightsByPoint.{point_id}") if point_id else None
    glob_wm = settings.get("nwpWeightsByMetric")
    out: dict[str, dict[str, float]] = {}
    for col in WEATHER_TARGETS:
        if isinstance(pt_wm, dict) and isinstance(pt_wm.get(col), dict) and pt_wm[col]:
            out[col] = {str(k): max(0.0, float(v)) for k, v in pt_wm[col].items()}
        elif isinstance(glob_wm, dict) and isinstance(glob_wm.get(col), dict) and glob_wm[col]:
            out[col] = {str(k): max(0.0, float(v)) for k, v in glob_wm[col].items()}
        else:
            out[col] = {str(k): max(0.0, float(v)) for k, v in base.items()}
    return out


def optimize_nwp_weights(
    point_id: str = "P008",
    horizon: str = "day_ahead",
    save: bool = True,
) -> dict[str, object]:
    """按历史实测误差（1/RMSE²）为风速/气温/太阳辐射分别计算多源 NWP 最优权重并可选持久化。"""
    pt = point_record(point_id)
    effective_pid = point_id
    if pt and pt.get("domain") not in ("weather", "mixed") and pt.get("weather_point_id"):
        effective_pid = str(pt["weather_point_id"])

    sources_meta = DB.list_nwp_sources()
    enabled_sources = [str(s["source_id"]) for s in sources_meta if s.get("enabled", True)]
    source_name_map = {str(s["source_id"]): str(s["name"]) for s in sources_meta}
    obs_df, _ = resolve_weather_observation_frame(effective_pid)
    obs_idx = obs_df.set_index("timestamp")[list(WEATHER_TARGETS)] if not obs_df.empty else pd.DataFrame(columns=list(WEATHER_TARGETS))

    # 读取该点位全周期最新发行版多源历史 NWP，提升与本地实测的重叠样本数
    raw_rows = DB.list_nwp_forecasts(effective_pid, None, 6000)
    per_source_df: dict[str, pd.DataFrame] = {}
    if raw_rows:
        df_all = pd.DataFrame(raw_rows)
        if not df_all.empty and "target_time_utc" in df_all.columns:
            df_all["timestamp"] = pd.to_datetime(df_all["target_time_utc"], utc=True, format="ISO8601")
            for sid, grp in df_all.groupby("source_id"):
                sid_str = str(sid)
                if enabled_sources and sid_str not in enabled_sources:
                    continue
                g = grp.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates("timestamp", keep="last").set_index("timestamp")
                per_source_df[sid_str] = g

    weights_by_metric: dict[str, dict[str, float]] = {}
    rankings_by_metric: dict[str, list[dict[str, object]]] = {}
    modes_by_metric: dict[str, str] = {}

    candidate_ids = list(dict.fromkeys([*enabled_sources, *per_source_df.keys()]))
    if not candidate_ids:
        candidate_ids = list(_DEFAULT_NWP_WEIGHTS.keys())

    for col in WEATHER_TARGETS:
        floor_err = max(0.05, _NWP_OUTLIER_FLOOR.get(col, 1.0) * 0.15)
        scores: dict[str, float] = {}
        col_ranks: list[dict[str, object]] = []
        has_obs_match = False

        if not obs_idx.empty and col in obs_idx.columns:
            actual_s = pd.to_numeric(obs_idx[col], errors="coerce").dropna()
        else:
            actual_s = pd.Series(dtype=float)

        for sid in candidate_ids:
            gdf = per_source_df.get(sid)
            if gdf is not None and col in gdf.columns:
                pred_s = pd.to_numeric(gdf[col], errors="coerce").dropna()
            else:
                pred_s = pd.Series(dtype=float)
            m = metric_values(actual_s, pred_s, target=col) if (not actual_s.empty and not pred_s.empty) else metric_values(pd.Series(dtype=float), pd.Series(dtype=float), target=col)
            n_match = int(m.get("sample_count") or 0)
            if n_match >= 4 and m.get("rmse") is not None:
                has_obs_match = True
                eff_rmse = max(float(m["rmse"]), floor_err)
                # 1/RMSE² 反方差定权：显著提升高准度信源权重、压低高误差源权重
                scores[sid] = 1.0 / (eff_rmse ** 2)
            col_ranks.append({
                "source_id": sid,
                "name": source_name_map.get(sid, sid),
                "sample_count": n_match,
                "metrics": m,
            })

        if has_obs_match and scores:
            modes_by_metric[col] = "observed_inv_rmse2"
            # 对无历史重叠样本的启用源给极小探索底权（或 0），保证已有实测优势源主导
            min_score = min(scores.values())
            for sid in candidate_ids:
                if sid not in scores and sid in per_source_df:
                    scores[sid] = min_score * 0.1
            total_s = sum(scores.values()) or 1.0
            norm_w = {sid: round(scores.get(sid, 0.0) / total_s, 4) for sid in candidate_ids}
        else:
            # 尚无本地实测重叠时，基于多源一致度（距离群体中位数越近权重越高）或等权分配
            modes_by_metric[col] = "consensus_equal"
            avail = [sid for sid in candidate_ids if sid in per_source_df] or candidate_ids
            eq = round(1.0 / max(len(avail), 1), 4)
            norm_w = {sid: (eq if sid in avail else 0.0) for sid in candidate_ids}

        # 精确补齐四舍五入尾差使和为 1.0
        if norm_w:
            top_sid = max(norm_w, key=lambda k: norm_w[k])
            diff = round(1.0 - sum(norm_w.values()), 4)
            norm_w[top_sid] = round(max(0.0, norm_w[top_sid] + diff), 4)

        weights_by_metric[col] = norm_w
        for item in col_ranks:
            item["weight"] = norm_w.get(str(item["source_id"]), 0.0)
        col_ranks.sort(key=lambda x: (-float(x["weight"]), float((x["metrics"] or {}).get("rmse") or 1e9)))
        rankings_by_metric[col] = col_ranks

    # 汇总三要素平均权重写回兼容字段 nwpWeights
    avg_weights: dict[str, float] = {}
    for sid in candidate_ids:
        vals = [weights_by_metric[c].get(sid, 0.0) for c in WEATHER_TARGETS]
        avg_weights[sid] = round(float(np.mean(vals)), 4)

    if save:
        settings = DB.get_settings()
        glob_wm = settings.get("nwpWeightsByMetric") if isinstance(settings.get("nwpWeightsByMetric"), dict) else {}
        merged_glob = {**glob_wm, **weights_by_metric}
        DB.save_settings({
            f"nwpWeightsByPoint.{effective_pid}": weights_by_metric,
            "nwpWeightsByMetric": merged_glob,
            "nwpWeights": avg_weights,
        })
        _HOT_CACHE.invalidate()

    return {
        "point_id": point_id,
        "effective_weather_point_id": effective_pid,
        "horizon": horizon,
        "saved": bool(save),
        "modes_by_metric": modes_by_metric,
        "weights_by_metric": weights_by_metric,
        "avg_weights": avg_weights,
        "rankings_by_metric": rankings_by_metric,
        "generated_at": now_iso(),
    }


def _fuse_nwp_rows_to_index(
    rows: list[dict[str, object]],
    future_index: pd.DatetimeIndex,
    src_weights: dict[str, float] | dict[str, dict[str, float]],
    enabled_set: set[str],
) -> pd.DataFrame | None:
    """多源 NWP 按要素加权融合，内置 >=3 源单点离群自动降权熔断（防单源故障尖峰拉飞整条曲线）。"""
    if not rows:
        return None
    nwp = pd.DataFrame(rows)
    if nwp.empty or "target_time_utc" not in nwp.columns:
        return None
    nwp["timestamp"] = pd.to_datetime(nwp["target_time_utc"], utc=True, format="ISO8601")
    if enabled_set:
        filtered = nwp[nwp["source_id"].isin(enabled_set)]
        if not filtered.empty:
            nwp = filtered
    is_per_metric = bool(src_weights) and any(col in src_weights and isinstance(src_weights[col], dict) for col in WEATHER_TARGETS)
    fused = pd.DataFrame(index=future_index, columns=list(WEATHER_TARGETS), dtype=float)
    grouped = {
        str(sid): grp.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates("timestamp", keep="last").set_index("timestamp")
        for sid, grp in nwp.groupby("source_id")
    }
    for col in WEATHER_TARGETS:
        col_w_map = src_weights.get(col, {}) if is_per_metric else src_weights
        mat_dict: dict[str, pd.Series] = {}
        for sid, g in grouped.items():
            if col in g.columns:
                mat_dict[sid] = pd.to_numeric(g[col], errors="coerce").reindex(future_index)
        if not mat_dict:
            continue
        mat = pd.DataFrame(mat_dict, index=future_index)
        # 逐时刻离群熔断：当某时刻 >=3 个有效源，偏离中位数超过 3.5 * max(MAD*1.4826, floor) 的单源权重临时降为 5%
        floor_scale = _NWP_OUTLIER_FLOOR.get(col, 1.5)
        valid_cnt = mat.notna().sum(axis=1)
        med = mat.median(axis=1)
        mad = mat.sub(med, axis=0).abs().median(axis=1) * 1.4826
        tol = np.maximum(mad, floor_scale) * 3.5

        num_acc = pd.Series(0.0, index=future_index)
        den_acc = pd.Series(0.0, index=future_index)
        for sid in mat.columns:
            s = mat[sid]
            base_w = max(0.001, float(col_w_map.get(sid, 0.2))) if isinstance(col_w_map, dict) else 0.2
            is_outlier = (valid_cnt >= 3) & s.notna() & ((s - med).abs() > tol)
            eff_w = pd.Series(base_w, index=future_index, dtype=float).where(~is_outlier, base_w * 0.05)
            num_acc = num_acc + s.fillna(0.0) * eff_w
            den_acc = den_acc + s.notna().astype(float) * eff_w
        fused[col] = num_acc.where(den_acc > 0) / den_acc.where(den_acc > 0)
    if int(fused.notna().all(axis=1).sum()) >= max(1, len(future_index) // 2):
        return fused.interpolate(method="time").ffill().bfill()
    return None


def nwp_weather_frame(point_id: str, horizon: str, future_index: pd.DatetimeIndex) -> pd.DataFrame:
    """多气象信源按要素加权融合（含离群熔断）+ 跨尺度复用 + 在线拉取，带防死直线兜底。"""
    settings = DB.get_settings()
    weights_by_metric = resolve_nwp_metric_weights(point_id)
    src_weights: dict[str, float] = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else dict(_DEFAULT_NWP_WEIGHTS)
    enabled_set = {str(s["source_id"]) for s in DB.list_nwp_sources() if s.get("enabled")}

    # 1. 优先融合 SQLite 中该周期多信源缓存的 NWP 预测（按要素权重 + 离群熔断）
    cached = DB.list_nwp_forecasts(point_id, horizon, max(horizon_count(horizon) * 6, 192))
    fused = _fuse_nwp_rows_to_index(cached, future_index, weights_by_metric, enabled_set)
    if fused is not None:
        return fused

    # 1b. 若当前周期缓存未覆盖目标窗口，跨周期复用该点位（如 week_ahead 已拉回的 7 天实时预报）
    cross_cached = DB.list_nwp_forecasts(point_id, None, max(horizon_count(horizon) * 8, 1200))
    fused_cross = _fuse_nwp_rows_to_index(cross_cached, future_index, weights_by_metric, enabled_set)
    if fused_cross is not None:
        return fused_cross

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
        provider_frame, per_source_frames, nwp_errors = multi.fetch_multi("forecast", future_index[0], future_index[-1])
        if nwp_errors:
            rlog = _ensure_runtime_logger()
            for sid, err_msg in nwp_errors.items():
                is_missing_key = "api_key" in str(err_msg).lower() or "not configured" in str(err_msg).lower()
                rlog.log_throttled(
                    f"nwp:fetch:{sid}:{point_id}" if not is_missing_key else f"nwp:key:{sid}",
                    "INFO" if is_missing_key else "WARNING",
                    "nwp",
                    "source_fetch_failed",
                    f"NWP 气象源 {sid} 拉取失败（点位 {point_id}）：{err_msg}",
                    cooldown_sec=21600.0 if is_missing_key else 300.0,
                )

    if provider_frame.empty:
        _ensure_runtime_logger().log_throttled(
            f"nwp:fallback:{point_id}:{horizon}",
            "WARNING",
            "nwp",
            "nwp_all_sources_fallback",
            f"点位 {point_id}（{horizon}）所有在线 NWP 源为空，已降级使用历史周期映射或模板数据",
            cooldown_sec=300.0,
        )
        # 优先取库内该点（或 P008）最新具有真实物理波动的 NWP 序列按 15min 槽位相位映射，杜绝退化成平坦死直线
        hist_nwp = _load_point_nwp_frame(point_id, limit=2000)
        if hist_nwp.empty and point_id != "P008":
            hist_nwp = _load_point_nwp_frame("P008", limit=2000)
        hist_nwp = _select_contiguous_weather_segment(hist_nwp, max_gap_days=7) if not hist_nwp.empty else hist_nwp
        has_variance = (
            not hist_nwp.empty
            and len(hist_nwp) >= 16
            and (float(hist_nwp["wind_speed_mps"].std()) > 0.05 or float(hist_nwp["temperature_c"].std()) > 0.05)
        )
        if has_variance:
            seq = hist_nwp[list(WEATHER_TARGETS)].reset_index(drop=True)
            n_seq = len(seq)
            mapped = pd.DataFrame([seq.iloc[i % n_seq] for i in range(len(future_index))], index=future_index)
            provider_frame = mapped
            per_source_frames = {"openmeteo-icon": provider_frame}
        else:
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
        _ensure_runtime_logger().log_throttled(
            f"nwp:cache_write:{point_id}",
            "WARNING",
            "nwp",
            "nwp_cache_write_failed",
            f"NWP 预测缓存回写失败（点位 {point_id}）",
            cooldown_sec=120.0,
            exc=exc,
        )
        print(f"[nwp] cache write failed for {point_id}: {exc}")
    return provider_frame


def fused_future_weather(
    point_id: str,
    horizon: str,
    future_index: pd.DatetimeIndex,
    local: pd.DataFrame | None = None,
    use_local_weather: bool | None = None,
) -> pd.DataFrame:
    nwp = nwp_weather_frame(point_id, horizon, future_index)
    cal_enabled = is_local_weather_calibration_enabled(point_id, use_local_weather)
    # 仅在启用本地微气象校准，且本地观测与目标起报窗口相差不超过 7 天时才参与偏差订正
    effective_local = None
    nwp_for_fusion = nwp
    if cal_enabled and local is not None and not local.empty and "timestamp" in local.columns and len(future_index):
        latest_local = pd.Timestamp(local["timestamp"].max())
        if latest_local.tzinfo is None:
            latest_local = latest_local.tz_localize("UTC")
        latest_local = latest_local.tz_convert("UTC")
        if abs((future_index[0] - latest_local).total_seconds()) <= 7 * 86400:
            effective_local = local
            # 拼接历史 NWP 与未来 NWP，确保 fuse_weather 能与近期本地观测重叠并算出真实的滚动偏差
            hist_nwp = _load_point_nwp_frame(point_id, limit=2000)
            if not hist_nwp.empty:
                hist_idx = hist_nwp.set_index("timestamp")[list(WEATHER_TARGETS)]
                nwp_for_fusion = nwp.combine_first(hist_idx).sort_index()
    settings = DB.get_settings()
    mw_cfg = settings.get(micro_weather_config_key(point_id))
    bias_window = int((mw_cfg.get("bias_window") if isinstance(mw_cfg, dict) and mw_cfg.get("bias_window") else None) or settings.get("biasWindow", 96) or 96)
    fused = fuse_weather(nwp_for_fusion, local=effective_local, bias_window=bias_window)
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


_HOT_CACHE = _HotResponseCache(ttl_seconds=30.0, maxsize=192)


def cached_pipeline(history, targets, capacity_limits, cache_scope, forecaster_type: str = "ridge"):
    return _PIPELINE_CACHE.get(history, targets, capacity_limits, cache_scope, forecaster_type=forecaster_type)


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
    "gbdt_tree": "梯度提升树 (GBDT)",
    "weighted_ensemble": "多模型加权平均集成",
}


def _apply_energy_physical_bounds(
    pred: pd.DataFrame,
    targets: tuple[str, ...],
    future_weather: pd.DataFrame,
    limits: dict[str, float],
) -> pd.DataFrame:
    """对所有策略统一施加物理硬约束：夜间零辐照光伏归零（仅在辐照传感器存在有效昼夜信号时启用）、非负与容量上限截断。"""
    out = pred.copy()
    fw = future_weather.reindex(out.index).ffill().bfill() if not future_weather.empty else pd.DataFrame(index=out.index)
    for col in targets:
        if col not in out.columns:
            continue
        if col == "pv_power_kw" and "solar_radiation_wm2" in fw.columns:
            rad = pd.to_numeric(fw["solar_radiation_wm2"], errors="coerce").fillna(0.0)
            # 仅当输入气象包含有效日照信号（峰值 > 15 W/m²）时执行夜间零辐照强制归零；
            # 若整段辐照恒为 0（例如辐射传感器缺测/离线），不盲目清零，避免误杀有效光伏曲线。
            if len(rad) > 0 and float(rad.max()) > 15.0:
                out[col] = np.where(rad <= 5.0, 0.0, out[col])
        if col in limits:
            out[col] = out[col].clip(0.0, limits[col])
        elif col in ENERGY_TARGETS or col in ("wind_speed_mps", "solar_radiation_wm2"):
            out[col] = out[col].clip(lower=0.0)
    return out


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
        return _apply_energy_physical_bounds(base_pred, targets, future_weather, limits)

    if strategy == "ridge_baseline":
        smoothed = base_pred.copy()
        for col in targets:
            if col in smoothed.columns:
                smoothed[col] = smoothed[col].rolling(3, min_periods=1, center=True).mean()
        return _apply_energy_physical_bounds(smoothed, targets, future_weather, limits)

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
        return _apply_energy_physical_bounds(out, targets, future_weather, limits)

    if strategy == "nonlinear_boost":
        out = base_pred.copy()
        fw = future_weather.reindex(out.index).ffill().bfill()
        for col in targets:
            if col not in out.columns:
                continue
            if col == "wind_power_kw" and "wind_speed_mps" in fw.columns:
                # 零均值相对风能非线性微调：避免与岭回归已有 wind_power_cube 特征双重叠加，仅在切入/切出与阵风偏离段做物理修正
                w = pd.to_numeric(fw["wind_speed_mps"], errors="coerce").fillna(0.0).clip(0.0, 35.0)
                hist_w = pd.to_numeric(history_indexed["wind_speed_mps"], errors="coerce").dropna() if "wind_speed_mps" in history_indexed.columns else pd.Series(dtype=float)
                w_ref = max(float(hist_w.median()) if not hist_w.empty else float(w.mean()), 2.0)
                rel_dev = np.clip((w - w_ref) / max(w_ref, 4.0), -1.0, 1.5)
                adj = 1.0 + np.clip(0.03 * rel_dev * np.abs(rel_dev), -0.05, 0.06)
                cut_in_scale = np.clip((w - 1.5) / 1.5, 0.0, 1.0)
                cut_out_scale = np.where(w > 25.0, np.clip(1.0 - (w - 25.0) / 5.0, 0.0, 1.0), 1.0)
                out[col] = out[col] * adj * cut_in_scale * cut_out_scale
            elif col == "pv_power_kw" and "solar_radiation_wm2" in fw.columns:
                # 零均值辐照非线性微调（仅在辐照传感器存在有效昼夜信号时启用夜间归零与辐照微调）
                s = pd.to_numeric(fw["solar_radiation_wm2"], errors="coerce").fillna(0.0).clip(lower=0.0)
                if len(s) > 0 and float(s.max()) > 15.0:
                    hist_s = pd.to_numeric(history_indexed["solar_radiation_wm2"], errors="coerce").dropna() if "solar_radiation_wm2" in history_indexed.columns else pd.Series(dtype=float)
                    s_pos = hist_s[hist_s > 20.0] if not hist_s.empty else s[s > 20.0]
                    s_ref = max(float(s_pos.mean()) if not s_pos.empty else 250.0, 50.0)
                    s_dev = np.clip((s - s_ref) / max(s_ref, 100.0), -1.0, 1.5)
                    out[col] = np.where(s <= 5.0, 0.0, out[col] * (1.0 + np.clip(0.025 * s_dev, -0.04, 0.04)))
            elif col == "load_kw" and "temperature_c" in fw.columns:
                # 极地热惯性相对偏差微调：以训练集历史均值气温为基准，避免与岭回归已有采暖温差特征双倍放大
                t_c = pd.to_numeric(fw["temperature_c"], errors="coerce").fillna(0.0)
                w_spd = pd.to_numeric(fw.get("wind_speed_mps"), errors="coerce").fillna(0.0).clip(0.0, 30.0) if "wind_speed_mps" in fw.columns else pd.Series(0.0, index=fw.index)
                hist_t_all = pd.to_numeric(history_indexed["temperature_c"], errors="coerce").dropna() if "temperature_c" in history_indexed.columns else pd.Series(dtype=float)
                hist_w_all = pd.to_numeric(history_indexed["wind_speed_mps"], errors="coerce").dropna() if "wind_speed_mps" in history_indexed.columns else pd.Series(dtype=float)
                t_base = float(hist_t_all.mean()) if not hist_t_all.empty else float(t_c.mean())
                w_base = float(hist_w_all.mean()) if not hist_w_all.empty else float(w_spd.mean())
                t_concat = pd.concat([hist_t_all.tail(16), t_c])
                t_inertia = t_concat.rolling(16, min_periods=1).mean().reindex(fw.index).fillna(t_c)
                # 仅当持续降温相对历史稳态偏冷/偏暖或阵风突增时，施加小幅热惯性滞后修正（幅度严格限制在 [-4%, +6%]）
                cold_delta = np.clip((t_base - t_inertia) / 220.0, -0.04, 0.05)
                chill_delta = np.clip((np.sqrt(w_spd) - np.sqrt(max(w_base, 0.0))) * 0.008, -0.015, 0.02)
                out[col] = out[col] * (1.0 + np.clip(cold_delta + chill_delta, -0.04, 0.06))
            elif col == "wind_speed_mps":
                # 南极下降风非对称阵风修正与 NWP 物理锚定
                nwp_w = pd.to_numeric(fw["wind_speed_mps"], errors="coerce").fillna(out[col]) if "wind_speed_mps" in fw.columns else out[col]
                gust_factor = 1.0 + np.clip((nwp_w - 8.0) / 80.0, -0.04, 0.09)
                out[col] = (0.65 * out[col] + 0.35 * nwp_w * gust_factor).rolling(3, min_periods=1, center=True).mean().clip(0.0, 45.0)
            elif col == "temperature_c":
                # 极地辐射增温与强风混合热惯性修正
                nwp_t = pd.to_numeric(fw["temperature_c"], errors="coerce").fillna(out[col]) if "temperature_c" in fw.columns else out[col]
                rad = pd.to_numeric(fw.get("solar_radiation_wm2"), errors="coerce").fillna(0.0).clip(0.0, 1400.0) if "solar_radiation_wm2" in fw.columns else pd.Series(0.0, index=out.index)
                wspd = pd.to_numeric(fw.get("wind_speed_mps"), errors="coerce").fillna(0.0).clip(0.0, 45.0) if "wind_speed_mps" in fw.columns else pd.Series(0.0, index=out.index)
                rad_warm = np.clip(rad / 1200.0 * 0.45, 0.0, 0.45)
                mix_cool = np.clip(np.sqrt(wspd) * 0.06, 0.0, 0.35)
                out[col] = (0.70 * out[col] + 0.30 * (nwp_t + rad_warm - mix_cool)).clip(-75.0, 25.0)
            elif col == "solar_radiation_wm2":
                # 低照度夜间归零门限 + 晴空包络平滑
                nwp_s = pd.to_numeric(fw["solar_radiation_wm2"], errors="coerce").fillna(out[col]).clip(0.0, 1400.0) if "solar_radiation_wm2" in fw.columns else out[col]
                blended = (0.60 * out[col] + 0.40 * nwp_s).rolling(3, min_periods=1, center=True).mean()
                out[col] = np.where((nwp_s <= 5.0) & (out[col] <= 12.0), 0.0, blended).clip(0.0, 1400.0)
        return _apply_energy_physical_bounds(out, targets, future_weather, limits)

    return _apply_energy_physical_bounds(base_pred, targets, future_weather, limits)


def predict_with_strategy(
    history_indexed: pd.DataFrame,
    targets: tuple[str, ...],
    horizon_steps: int,
    future_weather: pd.DataFrame,
    limits: dict[str, float],
    strategy: str,
    cache_key: str,
    exog_weather: pd.DataFrame | None = None,
) -> pd.DataFrame:
    """按指定模型策略生成预测曲线，支撑同点位多模型横向对比与加权集成（含 GBDT 梯度提升树）。"""
    if strategy == "gbdt_tree":
        if exog_weather is not None and not exog_weather.empty:
            pipe = IntegratedForecastPipeline().fit(
                history_indexed,
                targets=targets,
                capacity_limits=limits,
                exog_weather=exog_weather,
                forecaster_type="gbdt_tree",
            )
            base_pred = pipe.predict(horizon_steps, future_weather=future_weather)
        else:
            base_pred = cached_pipeline(
                history_indexed, targets, limits, f"{cache_key}:gbdt_tree", forecaster_type="gbdt_tree"
            ).predict(horizon_steps, future_weather=future_weather)
        return _apply_energy_physical_bounds(base_pred, targets, future_weather, limits)
    if exog_weather is not None and not exog_weather.empty:
        pipe = IntegratedForecastPipeline().fit(
            history_indexed, targets=targets, capacity_limits=limits, exog_weather=exog_weather
        )
        base_pred = pipe.predict(horizon_steps, future_weather=future_weather)
    else:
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
    use_local_weather: bool | None = None,
) -> dict[str, object]:
    """对同一预测点运行多种已训练/候选模型，横向比较误差并生成加权平均集成结果（支持指定查询日期与微气象校准开关）。"""
    if horizon not in HORIZONS:
        raise ValueError("unsupported horizon")
    kind = resolve_domain_kind(domain, None) or "combined"
    selected_strategies = [s for s in (strategies or ["hybrid_ridge", "ridge_baseline", "seasonal_persistence", "nonlinear_boost", "gbdt_tree"]) if s in MODEL_STRATEGIES and s != "weighted_ensemble"]
    if not selected_strategies:
        selected_strategies = ["hybrid_ridge", "ridge_baseline"]

    date_str = str(target_date).strip()[:10] if target_date else None
    if date_str and len(date_str) != 10:
        date_str = None

    limits = capacity_limits(point_id, object_id)
    cal_enabled = is_local_weather_calibration_enabled(point_id, use_local_weather)
    local_weather, _ = resolve_weather_observation_frame(point_id) if cal_enabled else (pd.DataFrame(), {})
    bounds = DB.get_data_date_bounds(point_id, "weather" if kind == "weather" else domain)
    nwp_ref_df = _load_point_nwp_frame(point_id, limit=3000) if kind == "weather" else pd.DataFrame()
    if kind == "weather":
        frame, _ = load_weather_training_frame(point_id, target_date=date_str, use_local_weather=cal_enabled)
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
        targets = resolve_energy_targets(point_id, frame, domain=domain, object_id=object_id)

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
            "validation_scatter_by_target": {},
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
        anchor_ts = weather_forecast_anchor(local_weather) if kind == "weather" else energy_forecast_anchor(frame)
        future_index = make_future_index(anchor_ts, horizon)

    train_exog = None
    full_exog = None
    if kind == "weather":
        # 气象验证严格禁用 val_df 真值作为输入特征：优先取同期 NWP（仅在与本地实测来源独立时），否则按训练集日周期外推
        use_nwp_for_val = not local_weather.empty and not nwp_ref_df.empty
        nwp_for_val = nwp_ref_df if use_nwp_for_val else None
        train_exog = build_weather_exog_frame(train_df, nwp_for_val)
        full_exog = build_weather_exog_frame(frame.set_index("timestamp"), nwp_for_val)
        val_weather = build_weather_val_exog(train_df, val_df, nwp_for_val)
        future_weather = val_weather if date_str else fused_future_weather(point_id, horizon, future_index, local=local_weather)
    else:
        val_weather = val_df[list(WEATHER_TARGETS)] if all(c in val_df.columns for c in WEATHER_TARGETS) else fused_future_weather(point_id, horizon, val_df.index, local=local_weather)
        if date_str:
            future_weather = val_weather
        else:
            linked_weather, _, _ = load_linked_weather_forecast(point_id, horizon, future_index)
            future_weather = linked_weather if linked_weather is not None else fused_future_weather(point_id, horizon, future_index, local=local_weather)

    saved_weights = DB.get_ensemble_weights(point_id, horizon, domain) or DB.get_settings().get(ensemble_weight_key(point_id, horizon, domain))
    model_results: list[dict[str, object]] = []
    val_preds: dict[str, pd.DataFrame] = {}
    fut_preds: dict[str, pd.DataFrame] = {}
    inv_rmse_scores: dict[str, float] = {}

    for strat in selected_strategies:
        val_pred = predict_with_strategy(
            train_df, targets, len(val_df), val_weather, limits, strat,
            f"val:{point_id}:{object_id}:{domain}:{date_str}", exog_weather=train_exog,
        )
        val_pred.index = val_df.index
        fut_pred = (
            val_pred.copy()
            if date_str
            else predict_with_strategy(
                frame.set_index("timestamp"), targets, len(future_weather), future_weather, limits, strat,
                f"fut:{point_id}:{object_id}:{domain}", exog_weather=full_exog,
            )
        )
        val_preds[strat] = val_pred
        fut_preds[strat] = fut_pred
        per_target = {col: metric_values(val_df[col], val_pred[col], target=col) for col in targets if col in val_df.columns and col in val_pred.columns}
        rmses = [m["rmse"] for m in per_target.values() if m.get("rmse") is not None]
        norm_rmses = [
            float(m["rmse"]) / max(float(TARGET_NORM_SCALE.get(col, 1.0)), 1e-6)
            for col, m in per_target.items()
            if m.get("rmse") is not None
        ]
        maes = [m["mae"] for m in per_target.values() if m.get("mae") is not None]
        biases = [m["bias"] for m in per_target.values() if m.get("bias") is not None]
        nmaes = [m["nmae"] for m in per_target.values() if m.get("nmae") is not None]
        r2s = [m["r2"] for m in per_target.values() if m.get("r2") is not None]
        passes = [m["pass_rate"] for m in per_target.values() if m.get("pass_rate") is not None]
        avg_rmse = float(np.mean(rmses)) if rmses else 1.0
        avg_norm_rmse = float(np.mean(norm_rmses)) if norm_rmses else 1.0
        # 多要素不同量纲（风速/气温/辐射）采用归一化 RMSE 定权，防止大数值量纲垄断权重
        inv_rmse_scores[strat] = 1.0 / max(avg_norm_rmse, 1e-4)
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

    # 权重归一化：优先使用传入自定义权重，其次已保存权重，否则按验证集归一化 1/RMSE 自动定权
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

    # 计算加权平均验证指标、P10/P50/P90 概率置信带与最终融合输出曲线
    ens_val = sum(val_preds[s][list(targets)] * weights[s] for s in selected_strategies)
    ens_fut = sum(fut_preds[s][list(targets)] * weights[s] for s in selected_strategies)
    ens_by_target: dict[str, dict[str, object]] = {}
    ens_residual_quantiles: dict[str, dict[str, object]] = {}
    ens_fut_bands: dict[str, tuple[pd.Series, pd.Series, pd.Series]] = {}
    val_solar = val_weather["solar_radiation_wm2"] if "solar_radiation_wm2" in val_weather.columns else None
    fut_solar = future_weather["solar_radiation_wm2"] if "solar_radiation_wm2" in future_weather.columns else None
    for col in targets:
        if col not in val_df.columns:
            continue
        m_col = metric_values(val_df[col], ens_val[col], target=col)
        q_info = calibrate_residual_quantiles(val_df[col], ens_val[col])
        val_p10, _, val_p90 = apply_quantile_bands(
            ens_val[col],
            q_info,
            target=col,
            upper_limit=limits.get(col),
            solar_radiation=val_solar,
            grow_with_lead=True,
        )
        cov = quantile_coverage_metrics(val_df[col], val_p10, val_p90)
        m_col["picp_80"] = cov["picp_80"]
        m_col["interval_width"] = cov["interval_width"]
        ens_by_target[col] = m_col
        ens_residual_quantiles[col] = q_info
        ens_fut_bands[col] = apply_quantile_bands(
            ens_fut[col],
            q_info,
            target=col,
            upper_limit=limits.get(col),
            solar_radiation=fut_solar,
            grow_with_lead=True,
        )

    ens_metrics: dict[str, object] = {
        key: (round(float(np.mean([m[key] for m in ens_by_target.values() if m.get(key) is not None])), 4)
              if any(m.get(key) is not None for m in ens_by_target.values()) else None)
        for key in ("mae", "rmse", "bias", "nmae", "r2", "pass_rate", "picp_80", "interval_width")
    }
    ens_metrics["by_target"] = ens_by_target

    # 验证期散点抽样（按要素分别输出，支持气象域风速/气温/辐射三要素切换诊断）
    primary_target = targets[0]
    scatter_by_target: dict[str, list[dict[str, object]]] = {}
    for col in targets:
        if col not in val_df.columns or col not in ens_val.columns:
            continue
        scatter_by_target[col] = [
            {
                "timestamp": idx.isoformat(),
                "actual": round(float(val_df.loc[idx, col]), 3),
                "predicted": round(float(ens_val.loc[idx, col]), 3),
                "error": round(float(ens_val.loc[idx, col] - val_df.loc[idx, col]), 3),
            }
            for idx in val_df.index[:96]
        ]
    scatter_points = scatter_by_target.get(primary_target, [])

    for item in model_results:
        item["weight"] = weights[str(item["strategy"])]

    eff_date = date_str or (pd.Timestamp(val_df.index[0]).strftime("%Y-%m-%d") if len(val_df.index) else now_iso()[:10])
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

    ens_series_rows: list[dict[str, object]] = []
    for idx, r in ens_fut.iterrows():
        row_dict: dict[str, object] = {"timestamp": idx.isoformat()}
        for c in targets:
            if c in r:
                row_dict[c] = round(float(r[c]), 3)
            if c in ens_fut_bands:
                p10_s, p50_s, p90_s = ens_fut_bands[c]
                row_dict[f"{c}_p10"] = round(float(p10_s.loc[idx]), 3)
                row_dict[f"{c}_p50"] = round(float(p50_s.loc[idx]), 3)
                row_dict[f"{c}_p90"] = round(float(p90_s.loc[idx]), 3)
        ens_series_rows.append(row_dict)

    season_phase = polar_season_phase(train_df.index)
    return {
        "point_id": point_id,
        "object_id": object_id,
        "horizon": horizon,
        "target_date": eff_date,
        "has_data": True,
        "available_date_range": bounds,
        "domain": domain,
        "polar_season_phase": season_phase,
        "targets": list(targets),
        "primary_target": primary_target,
        "weights": weights,
        "models": model_results,
        "ensemble": {
            "strategy": "weighted_ensemble",
            "name": MODEL_STRATEGIES["weighted_ensemble"],
            "metrics": ens_metrics,
            "residual_quantiles": ens_residual_quantiles,
            "series": ens_series_rows,
        },
        "validation_scatter": scatter_points,
        "validation_scatter_by_target": scatter_by_target,
        "generated_at": now_iso(),
    }


def _avg_normalized_mae(metrics_map: dict[str, object], targets: tuple[str, ...]) -> float | None:
    """将多目标验证 MAE 按标准量纲归一化求均值，用于防退化守卫对比新旧模型。"""
    vals: list[float] = []
    for col in targets:
        item = metrics_map.get(col)
        if isinstance(item, dict) and item.get("mae") is not None:
            scale = max(float(TARGET_NORM_SCALE.get(col, 1.0)), 1e-6)
            vals.append(float(item["mae"]) / scale)
    return float(np.mean(vals)) if vals else None


def train_model(
    point_id: str | None,
    target_kind: str,
    horizon: str,
    mode: str,
    window_size: int | None = None,
    object_id: str | None = None,
    strategy: str = "hybrid_ridge",
    use_local_weather: bool | None = None,
    domain: str | None = None,
    guard_mode: str | None = None,
) -> dict[str, object]:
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
    eff_domain = normalize_effective_domain(point_id, target_kind, domain)
    limits = capacity_limits(point_id, object_id)
    cal_enabled = is_local_weather_calibration_enabled(point_id, use_local_weather)
    DB.create_training_run(training_id, point_id, target_kind, horizon, mode, window_size, None, object_id, domain=eff_domain)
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
        local_weather_df, local_weather_meta = (
            resolve_weather_observation_frame(point_id)
            if cal_enabled
            else (pd.DataFrame(), {"requested_point_id": point_id, "source_point_ids": [], "inherited_from": None, "obs_count": 0})
        )
        if target_kind == "weather":
            frame, weather_fusion_meta = load_weather_training_frame(point_id, use_local_weather=cal_enabled)
        else:
            frame = load_power_training_frame(point_id)
        quality: dict[str, object] = {
            "curtailment_samples": 0,
            "adjusted_samples": 0,
            "local_weather_calibration_used": cal_enabled,
            "local_weather": local_weather_meta,
            "domain": eff_domain,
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
            frame = scale_demo_frame_for_point(load_demo_frame(), point_id, object_id)
            quality["fallback_demo_scaled"] = True
        energy_targets = resolve_energy_targets(point_id, frame, domain=eff_domain, object_id=object_id)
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
        season_phase = polar_season_phase(train_frame.index)
        quality["polar_season_phase"] = season_phase

        forecaster_type = "gbdt_tree" if strategy == "gbdt_tree" else "ridge"
        val_weather_for_band = test_frame[list(WEATHER_TARGETS)] if all(c in test_frame.columns for c in WEATHER_TARGETS) else pd.DataFrame(index=test_frame.index)

        if target_kind == "weather":
            # 气象模型严格使用无泄露外生气象特征（有独立实测时对齐 NWP，否则滞后 1 步）+ 无泄露验证期输入
            nwp_ref = _load_point_nwp_frame(point_id, limit=3000)
            use_nwp = not local_weather_df.empty and not nwp_ref.empty
            train_exog = build_weather_exog_frame(train_frame, nwp_ref if use_nwp else None)
            val_exog = build_weather_val_exog(train_frame, test_frame, nwp_ref if use_nwp else None)
            val_weather_for_band = val_exog
            pipeline = IntegratedForecastPipeline().fit(
                train_frame,
                targets=training_targets,
                capacity_limits=limits,
                exog_weather=train_exog,
                forecaster_type=forecaster_type,
            )
            base_pred = pipeline.predict(len(test_frame), future_weather=val_exog)
            prediction = (
                _apply_energy_physical_bounds(base_pred, training_targets, val_exog, limits)
                if strategy == "gbdt_tree"
                else apply_strategy_postprocess(base_pred, train_frame, training_targets, val_exog, limits, strategy)
            )
            quality["leakage_guarded"] = True
        else:
            pipeline = IntegratedForecastPipeline().fit(
                train_frame,
                targets=training_targets,
                capacity_limits=limits,
                forecaster_type=forecaster_type,
            )
            if strategy == "gbdt_tree":
                base_pred = pipeline.predict(len(test_frame), future_weather=test_frame[list(WEATHER_TARGETS)])
                prediction = _apply_energy_physical_bounds(base_pred, training_targets, test_frame[list(WEATHER_TARGETS)], limits)
            else:
                prediction = predict_with_strategy(
                    train_frame, training_targets, len(test_frame), test_frame[list(WEATHER_TARGETS)], limits, strategy, f"train:{point_id}:{object_id}:{eff_domain}"
                )
        prediction.index = test_frame.index

        metrics: dict[str, object] = {}
        residual_quantiles: dict[str, dict[str, object]] = {}
        val_solar = val_weather_for_band["solar_radiation_wm2"] if "solar_radiation_wm2" in val_weather_for_band.columns else None
        for target in training_targets:
            m_t = metric_values(test_frame[target], prediction[target], target=target)
            q_t = calibrate_residual_quantiles(test_frame[target], prediction[target])
            p10_t, _, p90_t = apply_quantile_bands(
                prediction[target],
                q_t,
                target=target,
                upper_limit=limits.get(target),
                solar_radiation=val_solar,
                grow_with_lead=True,
            )
            cov_t = quantile_coverage_metrics(test_frame[target], p10_t, p90_t)
            m_t["picp_80"] = cov_t["picp_80"]
            m_t["interval_width"] = cov_t["interval_width"]
            metrics[target] = m_t
            residual_quantiles[target] = q_t

        # 若同时含光伏与风电，额外校准新能源合计（renewable_power_kw）的分位残差供调度接口与储能备用使用
        if "pv_power_kw" in test_frame.columns and "wind_power_kw" in test_frame.columns and "pv_power_kw" in prediction.columns and "wind_power_kw" in prediction.columns:
            ren_actual = pd.to_numeric(test_frame["pv_power_kw"], errors="coerce").fillna(0.0) + pd.to_numeric(test_frame["wind_power_kw"], errors="coerce").fillna(0.0)
            ren_pred = pd.to_numeric(prediction["pv_power_kw"], errors="coerce").fillna(0.0) + pd.to_numeric(prediction["wind_power_kw"], errors="coerce").fillna(0.0)
            residual_quantiles["renewable_power_kw"] = calibrate_residual_quantiles(ren_actual, ren_pred)
        elif "pv_power_kw" in residual_quantiles:
            residual_quantiles["renewable_power_kw"] = dict(residual_quantiles["pv_power_kw"])
        elif "wind_power_kw" in residual_quantiles:
            residual_quantiles["renewable_power_kw"] = dict(residual_quantiles["wind_power_kw"])

        # 防退化守卫：滚动更新时若开启 anti_degrade，新模型验证误差劣于旧 active 模型超过 5% 且样本增长不足 96 条，保留旧模型激活状态
        guard_info: dict[str, object] = {
            "guard_mode": guard_mode or "always_activate",
            "guard_action": "activated",
            "previous_model_id": None,
            "previous_mae": None,
            "new_mae": None,
            "polar_season_phase": season_phase,
        }
        register_status = "active"
        if mode == "rolling" and guard_mode == "anti_degrade":
            existing_active = DB.list_models(
                point_id=point_id,
                horizon=horizon,
                object_id=object_id,
                limit=10,
                target_kind=target_kind,
                domain=eff_domain,
            )
            prev_active = next((m for m in existing_active if m.get("status") == "active"), None)
            if prev_active:
                prev_metrics = prev_active.get("metrics") if isinstance(prev_active.get("metrics"), dict) else {}
                prev_norm = _avg_normalized_mae(prev_metrics, training_targets)
                new_norm = _avg_normalized_mae(metrics, training_targets)
                prev_samples = int((prev_active.get("hyperparams") or {}).get("train_sample_count") or 0)
                new_samples = int(len(train_frame))
                sample_delta = (new_samples - prev_samples) if prev_samples > 0 else 0
                guard_info["previous_model_id"] = prev_active.get("model_id")
                guard_info["previous_mae"] = round(prev_norm, 5) if prev_norm is not None else None
                guard_info["new_mae"] = round(new_norm, 5) if new_norm is not None else None
                guard_info["sample_delta"] = sample_delta
                if prev_norm is not None and new_norm is not None and new_norm > prev_norm * 1.05 and sample_delta < 96:
                    register_status = "retired"
                    guard_info["guard_action"] = "kept_previous"
                    guard_info["reason"] = f"新模型归一化 MAE ({new_norm:.4f}) 劣于旧生效模型 ({prev_norm:.4f}) 超 5%，自动保留旧版"

        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        model_weights = pipeline.model.to_artifact() if pipeline.model else {"targets": list(training_targets), "alpha": 1.0, "feature_count": 0, "capacity_limits": limits, "coefficients": {}}
        artifact = {
            **model_weights,
            "model_id": model_id,
            "point_id": point_id,
            "object_id": object_id,
            "domain": eff_domain,
            "model_type": strategy,
            "strategy": strategy,
            "model_label": MODEL_STRATEGIES[strategy],
            "target_kind": target_kind,
            "horizon": horizon,
            "polar_season_phase": season_phase,
            "residual_quantiles": residual_quantiles,
            "curtailment_policy": curtail_policy,
            "data_quality": quality,
            "trained_at": now_iso(),
        }
        artifact_path = MODEL_DIR / f"{model_id}.json"
        artifact_path.write_text(json.dumps(artifact, ensure_ascii=False, indent=2), encoding="utf-8")
        model = {
            "model_id": model_id,
            "model_name": f"{MODEL_STRATEGIES[strategy]} 15分钟",
            "model_type": strategy,
            "target_kind": target_kind,
            "domain": eff_domain,
            "horizon": horizon,
            "point_id": point_id,
            "object_id": object_id,
            "version": now_dt().strftime("v%Y%m%d%H%M%S"),
            "status": register_status,
            "artifact_path": str(artifact_path),
            "hyperparams": {
                "alpha": 1.0,
                "mode": mode,
                "window_size": window_size,
                "train_sample_count": int(len(train_frame)),
                "strategy": strategy,
                "domain": eff_domain,
                "polar_season_phase": season_phase,
                "engine": model_weights.get("engine", "ridge_linear"),
                "capacity_limits": limits,
                "curtailment_policy": curtail_policy,
                "data_quality": quality,
            },
            "metrics": {**metrics, "data_quality": quality},
        }
        DB.register_model(model)
        DB.finish_training_run(training_id, "success", model_id, len(train_frame), metrics)
        if mode == "rolling":
            DB.save_model_update({
                "update_id": new_id("UPD"),
                "model_id": model_id,
                "point_id": point_id,
                "object_id": object_id,
                "horizon": horizon,
                "update_strategy": "rolling_window",
                "window_size": len(frame),
                "sample_count": len(train_frame),
                "status": "success",
                "details": {
                    "training_id": training_id,
                    "metrics": metrics,
                    "strategy": strategy,
                    "domain": eff_domain,
                    **guard_info,
                },
            })
        return {
            "training_id": training_id,
            "model_id": model_id,
            "object_id": object_id,
            "domain": eff_domain,
            "status": "success",
            "model_status": register_status,
            "polar_season_phase": season_phase,
            "guard": guard_info,
            "sample_count": len(train_frame),
            "metrics": {**metrics, "data_quality": quality},
            "residual_quantiles": residual_quantiles,
            "artifact_path": str(artifact_path),
            "capacity_limits": limits,
            "curtailment_policy": "use_available_power_when_flagged",
        }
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
        pt = point_record(str(run["point_id"])) if run["point_id"] else None
        raw_targets = WEATHER_TARGETS if forecast_kind == "weather" else ENERGY_TARGETS if forecast_kind == "energy" else (*WEATHER_TARGETS, *ENERGY_TARGETS)
        details: dict[str, object] = {}
        paired = 0
        for target in raw_targets:
            # 过滤掉与该点位物理装机无关的能量列（如纯风电点的 pv_power_kw / load_kw）
            if pt and target == "pv_power_kw" and float(pt.get("pv", 0) or 0) <= 0:
                continue
            if pt and target == "wind_power_kw" and float(pt.get("wind", 0) or 0) <= 0:
                continue
            if pt and target == "load_kw" and float(pt.get("load_capacity_kw", 0) or 0) <= 0:
                continue
            table = "weather_forecasts" if target in WEATHER_TARGETS else "energy_forecasts"
            actual_table = "weather_observations" if target in WEATHER_TARGETS else "energy_measurements"
            forecast_rows = conn.execute(f"SELECT target_time_utc,{target} AS value FROM {table} WHERE run_id=? AND {target} IS NOT NULL", (run_id,)).fetchall()
            if not forecast_rows:
                continue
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
            actual_rows = conn.execute(f"SELECT timestamp_utc,{actual_sql} AS value,{flag_sql} AS curtailment_flag FROM {actual_table} WHERE point_id=? AND {target} IS NOT NULL{source_filter}", (run["point_id"],)).fetchall()
            actual = pd.Series({parse_dt(row["timestamp_utc"]): row["value"] for row in actual_rows}, dtype=float)
            predicted = pd.Series({parse_dt(row["target_time_utc"]): row["value"] for row in forecast_rows}, dtype=float)
            result = metric_values(actual, predicted, target=target)
            paired_times = set(actual.index).intersection(predicted.index)
            result["curtailment_samples"] = int(sum(bool(row["curtailment_flag"]) and parse_dt(row["timestamp_utc"]) in paired_times for row in actual_rows)) if target in {"pv_power_kw", "wind_power_kw"} else 0
            details[target] = result
            paired += int(result["sample_count"] or 0)
        available = [value for value in details.values() if value.get("sample_count", 0)]
        status = "success" if available else "pending"
        aggregate = {key: round(float(np.mean([float(value[key]) for value in available if value.get(key) is not None])), 4) for key in ("mae", "rmse", "bias", "nmae")} if available else {key: None for key in ("mae", "rmse", "bias", "nmae")}
        pass_vals = [float(value["pass_rate"]) for value in available if value.get("pass_rate") is not None]
        avg_pass = round(float(np.mean(pass_vals)), 2) if pass_vals else None
        evaluation = {"evaluation_id": previous["evaluation_id"] if previous else new_id("EVA"), "run_id": run_id, "point_id": run["point_id"], "object_id": run["object_id"], "forecast_kind": forecast_kind, "horizon": run["horizon"], "window_start": None, "window_end": None, "sample_count": paired, "status": status, **aggregate, "pass_rate": avg_pass, "coverage": avg_pass, "metrics": details, "evaluation_basis": "available_power_only_when_confirmed"}
    DB.save_evaluation(evaluation)
    return evaluation


def resolve_model_artifact_for_run(
    point_id: str,
    kind: str,
    horizon: str,
    object_id: str | None = None,
    requested_model_id: str | None = None,
    domain: str | None = None,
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

    record = DB.get_active_model(point_id, kind, horizon, object_id, domain=domain)
    if not record:
        return None, None
    apath = Path(str(record.get("artifact_path") or ""))
    if not apath.is_file():
        _ensure_runtime_logger().log_throttled(
            f"model:missing:{record.get('model_id')}",
            "WARNING",
            "model",
            "artifact_missing",
            f"生效模型权重文件不存在，已降级在线兜底：{apath}",
            cooldown_sec=300.0,
            details={"point_id": point_id, "horizon": horizon, "model_id": record.get("model_id")},
        )
        return None, None
    try:
        artifact = json.loads(apath.read_text(encoding="utf-8"))
        return record, artifact
    except Exception as exc:
        _ensure_runtime_logger().log_throttled(
            f"model:corrupt:{record.get('model_id')}",
            "WARNING",
            "model",
            "artifact_load_failed",
            f"生效模型权重反序列化失败，已降级在线兜底：{apath}",
            cooldown_sec=300.0,
            details={"point_id": point_id, "horizon": horizon, "model_id": record.get("model_id")},
            exc=exc,
        )
        return None, None


def execute_run(
    run_id: str,
    point_id: str,
    kind: str,
    horizon: str,
    model_id: str | None = None,
    use_local_weather: bool | None = None,
    domain: str | None = None,
) -> dict[str, object]:
    try:
        with DB.connection() as conn:
            run_row = conn.execute("SELECT object_id, model_id FROM forecast_runs WHERE run_id=?", (run_id,)).fetchone()
        object_id = str(run_row["object_id"]) if run_row and run_row["object_id"] else None
        requested_model_id = model_id or (str(run_row["model_id"]) if run_row and run_row["model_id"] else None)
        eff_domain = normalize_effective_domain(point_id, kind, domain)
        limits = capacity_limits(point_id, object_id)
        cal_enabled = is_local_weather_calibration_enabled(point_id, use_local_weather)
        local_weather, local_weather_meta = (
            resolve_weather_observation_frame(point_id)
            if cal_enabled
            else (pd.DataFrame(), {"requested_point_id": point_id, "source_point_ids": [], "inherited_from": None, "obs_count": 0})
        )
        weather_source_label = "NWP + 本地微气象校准" if cal_enabled else "公开NWP（未启用本地微气象校准）"
        linked_weather_point_id: str | None = None
        linked_weather_run_id: str | None = None

        model_record, model_artifact = resolve_model_artifact_for_run(
            point_id, kind, horizon, object_id=object_id, requested_model_id=requested_model_id, domain=eff_domain
        )
        # 若显式要求关闭/开启微气象校准且未指定特定 model_id，避免误用校准模式相反的旧磁盘模型
        if kind == "weather" and not requested_model_id and model_artifact is not None:
            art_cal = (model_artifact.get("data_quality") or {}).get("local_weather_calibration_used")
            if art_cal is not None and bool(art_cal) != cal_enabled:
                model_record, model_artifact = None, None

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
            fallback_pred = cached_pipeline(hist_idx, targets, eff_limits, fallback_cache_key).predict(horizon, future_weather=fw)
            return _apply_energy_physical_bounds(fallback_pred, targets, fw, eff_limits)

        if kind == "weather":
            fused_train, weather_fusion_meta = load_weather_training_frame(point_id, use_local_weather=cal_enabled)
            history = fused_train if len(fused_train) >= 64 else load_demo_frame()[["timestamp", *WEATHER_TARGETS]]
            history_indexed = history.set_index("timestamp")
            future_index = make_future_index(weather_forecast_anchor(local_weather if cal_enabled else None), horizon)
            # 若即将使用的 MOS 磁盘模型本身基于「原始 NWP -> 本地微气象」训练，则直接喂入原始多源 NWP，避免偏差双重叠加
            art_uses_mos = (
                model_artifact is not None
                and bool((model_artifact.get("data_quality") or {}).get("local_weather_calibration_used"))
                and int(((model_artifact.get("data_quality") or {}).get("weather_fusion") or {}).get("overlap_count") or 0) >= 32
            )
            if art_uses_mos and cal_enabled:
                future_weather = nwp_weather_frame(point_id, horizon, future_index)
            else:
                future_weather = fused_future_weather(
                    point_id, horizon, future_index, local=local_weather if cal_enabled else None, use_local_weather=cal_enabled
                )
            if model_record is not None and model_artifact is not None:
                predictions = _predict_with_optional_artifact(
                    history_indexed, WEATHER_TARGETS, future_weather, {}, f"weather:{point_id}:cal={int(cal_enabled)}"
                )
            else:
                # 无磁盘模型在线兜底时，同样采用无泄露外生气象拟合，杜绝恒等泄露
                nwp_ref = _load_point_nwp_frame(point_id, limit=3000)
                exog_hist = build_weather_exog_frame(
                    history_indexed,
                    nwp_ref if (cal_enabled and not local_weather.empty and not nwp_ref.empty) else None,
                )
                predictions = IntegratedForecastPipeline().fit(
                    history_indexed, targets=WEATHER_TARGETS, exog_weather=exog_hist
                ).predict(horizon, future_weather=future_weather)
            src_text = "公开NWP + 本地微气象校准" if (cal_enabled and len(local_weather) > 0) else "公开多源 NWP 基准"
            rows = [{"timestamp": index.isoformat(), **{column: float(value) for column, value in row.items()}, "source": src_text, "quality_score": 0.92 if cal_enabled else 0.88} for index, row in predictions.iterrows()]
            weather_source_label = (
                f"NWP({weather_fusion_meta.get('nwp_history_count', 0)}) + 本地微气象({weather_fusion_meta.get('local_obs_count', 0)})"
                if cal_enabled
                else f"公开NWP({weather_fusion_meta.get('nwp_history_count', 0)}) · 未启用本地校准"
            )
        else:
            settings = DB.get_settings()
            hc_cfg = settings.get(history_center_config_key(point_id))
            hc_cfg = hc_cfg if isinstance(hc_cfg, dict) else {}
            curtail_policy = str(hc_cfg.get("curtailment_policy") or settings.get("curtailmentCleaningPolicy", "upper_envelope_filter") or "upper_envelope_filter")
            curtail_quantile = float(hc_cfg.get("envelope_quantile") or settings.get("curtailmentEnvelopeQuantile", 0.85) or 0.85)
            curtail_ratio = float(hc_cfg.get("drop_ratio") or settings.get("curtailmentDropRatio", 0.45) or 0.45)
            history = load_power_training_frame(point_id)
            source_history = history if len(history) >= 64 else scale_demo_frame_for_point(load_demo_frame(), point_id, object_id)
            source_history, quality = prepare_power_training_frame(source_history)
            source_history, unknown_curtail_meta = clean_unknown_curtailment_training_frame(
                source_history, policy=curtail_policy, quantile=curtail_quantile, drop_ratio=curtail_ratio
            )
            history_indexed = source_history.set_index("timestamp")
            anchor_source = history if not history.empty else local_weather
            future_index = make_future_index(energy_forecast_anchor(anchor_source), horizon)
            # 优先读取绑定气象预测点的已存储气象预测结果作为新能源/负荷预测的输入条件
            linked_weather, linked_weather_point_id, linked_weather_run_id = load_linked_weather_forecast(point_id, horizon, future_index)
            if linked_weather is not None:
                future_weather = linked_weather
                weather_source_label = f"气象预测输入({linked_weather_point_id}:{linked_weather_run_id})"
            else:
                future_weather = fused_future_weather(point_id, horizon, future_index, local=local_weather, use_local_weather=cal_enabled)
            energy_targets = resolve_energy_targets(point_id, source_history, domain=eff_domain, object_id=object_id)
            targets = energy_targets if kind == "energy" else (*WEATHER_TARGETS, *energy_targets)
            predictions = _predict_with_optional_artifact(
                history_indexed, targets, future_weather, limits, f"energy:{point_id}:{object_id}:{eff_domain}:{kind}:{curtail_policy}"
            )
            q_score = 0.90 if quality["adjusted_samples"] or unknown_curtail_meta.get("suspected_total_samples") else 0.86
            rows = []
            for index, row in predictions.iterrows():
                # 仅写入本次真实预测的目标列，杜绝纯新能源点向 load.db 串写、纯负荷点向 renewgen.db 串写
                item: dict[str, object] = {
                    "timestamp": index.isoformat(),
                    **{column: float(row[column]) for column in targets if column in row and pd.notna(row[column])},
                    "source": weather_source_label,
                    "quality_score": q_score,
                }
                if "pv_power_kw" in item:
                    item["pv_available_power_kw"] = item["pv_power_kw"]
                if "wind_power_kw" in item:
                    item["wind_available_power_kw"] = item["wind_power_kw"]
                if "pv_power_kw" in item or "wind_power_kw" in item:
                    item["prediction_basis"] = f"unknown_curtailment_{curtail_policy}"
                else:
                    item["prediction_basis"] = "load_forecast"
                rows.append(item)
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
            "local_weather_calibration_used": cal_enabled,
            "evaluation": evaluate_run(run_id),
        }
    except Exception as exc:
        DB.finish_run(run_id, "failed", 0, str(exc))
        _ensure_runtime_logger().log(
            "ERROR",
            "forecast",
            "execute_run_failed",
            f"预测任务执行失败 run_id={run_id} point_id={point_id} kind={kind} horizon={horizon}",
            exc=exc,
        )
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
    failed_cnt = 0
    for point_id, object_id in targets:
        # 域隔离守卫：纯气象站（domain='weather'）严禁走 combined/energy 功率分支，始终按 weather 调度
        pt_rec = point_record(point_id)
        eff_kind = "weather" if (pt_rec and pt_rec.get("domain") == "weather") else str(schedule["forecast_kind"])
        run_id = new_id("FC")
        DB.create_run(run_id, point_id, eff_kind, schedule["horizon"], "scheduled", object_id=object_id)
        try:
            execute_run(run_id, point_id, eff_kind, schedule["horizon"])
            run_ids.append(run_id)
        except Exception as exc:
            failed_cnt += 1
            _ensure_runtime_logger().log_throttled(
                f"schedule:point:{schedule.get('schedule_id')}:{point_id}",
                "ERROR",
                "scheduler",
                "schedule_point_failed",
                f"定时计划 {schedule.get('schedule_id')} 点位 {point_id} 预测失败（已隔离继续后续点位）",
                cooldown_sec=300.0,
                exc=exc,
            )
    # 无论部分或全部点位是否失败，均推进 next_run_at，避免 15s 调度循环死循环重复触发
    if targets:
        last_run_id = run_ids[-1] if run_ids else str(schedule.get("last_run_id") or "")
        DB.mark_schedule_run(schedule["schedule_id"], last_run_id, next_schedule_at(schedule))
    if failed_cnt > 0:
        _ensure_runtime_logger().log(
            "WARNING",
            "scheduler",
            "schedule_partial_failed",
            f"定时计划 {schedule.get('schedule_id')} 完成：成功 {len(run_ids)} / 失败 {failed_cnt}",
        )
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


AUTO_ROLLING_DEFAULTS: dict[str, object] = {
    "autoRollingUpdateEnabled": True,
    "autoRollingIntervalHours": 24,
    "autoRollingWindowDays": 30,
    "autoRollingGuardMode": "anti_degrade",
    "autoRollingLastRunAt": None,
}


def get_auto_rolling_config() -> dict[str, object]:
    """读取自动滚动更新配置并填充合理默认值。"""
    settings = DB.get_settings()
    enabled = bool(settings.get("autoRollingUpdateEnabled", AUTO_ROLLING_DEFAULTS["autoRollingUpdateEnabled"]))
    try:
        interval_hours = max(1, min(720, int(settings.get("autoRollingIntervalHours") or AUTO_ROLLING_DEFAULTS["autoRollingIntervalHours"])))
    except (TypeError, ValueError):
        interval_hours = 24
    try:
        window_days = max(7, min(365, int(settings.get("autoRollingWindowDays") or AUTO_ROLLING_DEFAULTS["autoRollingWindowDays"])))
    except (TypeError, ValueError):
        window_days = 30
    guard_mode = str(settings.get("autoRollingGuardMode") or AUTO_ROLLING_DEFAULTS["autoRollingGuardMode"]).strip()
    if guard_mode not in {"anti_degrade", "always_activate"}:
        guard_mode = "anti_degrade"
    last_run_at = settings.get("autoRollingLastRunAt")
    next_run_at = None
    if enabled:
        if last_run_at:
            try:
                next_run_at = (parse_dt(str(last_run_at)) + timedelta(hours=interval_hours)).isoformat()
            except Exception:
                next_run_at = (now_dt() + timedelta(hours=interval_hours)).isoformat()
        else:
            next_run_at = (now_dt() + timedelta(hours=interval_hours)).isoformat()
    return {
        "enabled": enabled,
        "interval_hours": interval_hours,
        "window_days": window_days,
        "window_steps": window_days * 96,
        "guard_mode": guard_mode,
        "last_run_at": last_run_at,
        "next_run_at": next_run_at,
    }


def _load_point_quantile_map(point_id: str, horizon: str) -> dict[str, dict[str, object]]:
    """读取指定点位与周期生效模型落盘 JSON 中保存的验证期残差分位表，供调度输入与储能备用计算复用。"""
    qmap: dict[str, dict[str, object]] = {}
    try:
        models = DB.list_models(point_id=point_id, horizon=horizon, limit=20)
        for m in models:
            if m.get("status") != "active":
                continue
            apath_raw = str(m.get("artifact_path") or "").strip()
            if not apath_raw:
                continue
            apath = Path(apath_raw)
            if not apath.is_file():
                continue
            art = json.loads(apath.read_text(encoding="utf-8"))
            if not isinstance(art, dict):
                continue
            rq = art.get("residual_quantiles")
            if isinstance(rq, dict):
                for k, v in rq.items():
                    if k not in qmap and isinstance(v, dict):
                        qmap[str(k)] = dict(v)
    except Exception as exc:
        _ensure_runtime_logger().log_throttled(
            f"quantile_map:{point_id}:{horizon}",
            "WARNING",
            "model",
            "quantile_map_load_failed",
            f"读取点位 {point_id}（{horizon}）模型残差分位表失败，已回退默认区间",
            cooldown_sec=300.0,
            exc=exc,
        )
    return qmap


_ROLLING_LOCK = threading.Lock()


def run_auto_rolling_updates(
    *,
    force: bool = False,
    point_ids: list[str] | None = None,
    domain: str | None = None,
    horizon: str | None = None,
    guard_mode_override: str | None = None,
) -> dict[str, object]:
    """对当前已激活的模型执行跨季滚动重训，并在启用防退化守卫时自动保留更优旧版本（带非阻塞并发锁）。"""
    if not _ROLLING_LOCK.acquire(blocking=False):
        return {
            "status": "busy",
            "reason": "rolling_update_in_progress",
            "message": "自动滚动更新正在执行中，请稍候再试",
            "total": 0,
            "activated": 0,
            "kept_previous": 0,
            "failed": 0,
            "items": [],
        }
    try:
        return _run_auto_rolling_updates_locked(
            force=force,
            point_ids=point_ids,
            domain=domain,
            horizon=horizon,
            guard_mode_override=guard_mode_override,
        )
    finally:
        _ROLLING_LOCK.release()


def _run_auto_rolling_updates_locked(
    *,
    force: bool = False,
    point_ids: list[str] | None = None,
    domain: str | None = None,
    horizon: str | None = None,
    guard_mode_override: str | None = None,
) -> dict[str, object]:
    cfg = get_auto_rolling_config()
    if not force:
        if not cfg["enabled"]:
            return {"status": "skipped", "reason": "auto_rolling_disabled", "config": cfg, "items": []}
        last_run = cfg.get("last_run_at")
        if last_run:
            try:
                due_at = parse_dt(str(last_run)) + timedelta(hours=int(cfg["interval_hours"]))
                if now_dt() < due_at:
                    return {"status": "skipped", "reason": "not_due_yet", "config": cfg, "items": []}
            except Exception:
                pass

    eff_guard = guard_mode_override or str(cfg["guard_mode"])
    window_steps = int(cfg["window_steps"])
    point_filter = set(point_ids) if point_ids else None
    active_models = [m for m in DB.list_models(limit=200) if m.get("status") == "active"]

    seen_groups: set[tuple[str | None, str, str, str]] = set()
    targets_to_update: list[dict[str, object]] = []
    for m in active_models:
        pid = str(m.get("point_id") or "") or None
        m_domain = str(m.get("domain") or normalize_effective_domain(pid, str(m.get("target_kind") or "combined"), None))
        m_horizon = str(m.get("horizon") or "day_ahead")
        m_kind = str(m.get("target_kind") or "combined")
        if point_filter and pid not in point_filter:
            continue
        if domain and domain != "all" and m_domain != domain:
            continue
        if horizon and m_horizon != horizon:
            continue
        group_key = (pid, m_domain, m_horizon, m_kind)
        if group_key in seen_groups:
            continue
        seen_groups.add(group_key)
        targets_to_update.append(m)

    # 若当前尚无已激活模型且用户手工触发，兜底对核心默认点位执行一次日前滚动训练
    if not targets_to_update and force:
        fallback_pid = (list(point_filter)[0] if point_filter else "P001")
        fallback_domain = domain if (domain and domain != "all") else "renewable"
        fallback_kind = "weather" if fallback_domain == "weather" else "energy"
        targets_to_update.append({
            "point_id": fallback_pid,
            "target_kind": fallback_kind,
            "domain": fallback_domain,
            "horizon": horizon or "day_ahead",
            "model_type": "hybrid_ridge",
            "object_id": None,
        })

    items: list[dict[str, object]] = []
    activated_cnt = 0
    kept_cnt = 0
    failed_cnt = 0
    for m in targets_to_update:
        pid = str(m.get("point_id") or "") or None
        m_kind = str(m.get("target_kind") or "combined")
        m_domain = str(m.get("domain") or normalize_effective_domain(pid, m_kind, None))
        m_horizon = str(m.get("horizon") or "day_ahead")
        m_obj = str(m.get("object_id") or "") or None
        strat = str((m.get("hyperparams") or {}).get("strategy") or m.get("model_type") or "hybrid_ridge")
        if strat not in MODEL_STRATEGIES or strat == "weighted_ensemble":
            strat = "hybrid_ridge"
        try:
            res = train_model(
                pid,
                m_kind,
                m_horizon,
                "rolling",
                window_size=window_steps,
                object_id=m_obj,
                strategy=strat,
                domain=m_domain,
                guard_mode=eff_guard,
            )
            guard = res.get("guard") if isinstance(res.get("guard"), dict) else {}
            action = str(guard.get("guard_action") or "activated")
            if action == "kept_previous":
                kept_cnt += 1
            else:
                activated_cnt += 1
            items.append({
                "point_id": pid,
                "domain": m_domain,
                "horizon": m_horizon,
                "strategy": strat,
                "model_id": res.get("model_id"),
                "model_status": res.get("model_status"),
                "polar_season_phase": res.get("polar_season_phase"),
                "guard_action": action,
                "previous_model_id": guard.get("previous_model_id"),
                "previous_mae": guard.get("previous_mae"),
                "new_mae": guard.get("new_mae"),
                "reason": guard.get("reason"),
            })
        except Exception as exc:
            failed_cnt += 1
            _ensure_runtime_logger().log(
                "ERROR",
                "rolling_update",
                "auto_rolling_failed",
                f"自动滚动更新失败 point_id={pid} domain={m_domain} horizon={m_horizon} strategy={strat}",
                exc=exc,
            )
            items.append({
                "point_id": pid,
                "domain": m_domain,
                "horizon": m_horizon,
                "strategy": strat,
                "guard_action": "failed",
                "error": str(exc),
            })

    ran_at = now_iso()
    DB.save_settings({"autoRollingLastRunAt": ran_at})
    _HOT_CACHE.invalidate()
    return {
        "status": "completed",
        "ran_at": ran_at,
        "guard_mode": eff_guard,
        "window_days": cfg["window_days"],
        "total": len(items),
        "activated": activated_cnt,
        "kept_previous": kept_cnt,
        "failed": failed_cnt,
        "items": items,
    }


class SchedulerThread(threading.Thread):
    daemon = True

    def __init__(self) -> None:
        super().__init__(name="forecast-scheduler")
        self.stop_event = threading.Event()
        self._started_at = time.monotonic()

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
                # 服务稳定运行超过 120 秒后按配置周期检查自动滚动更新（避免刚启动或短时单测时意外触发）
                if time.monotonic() - self._started_at >= 120:
                    cfg = get_auto_rolling_config()
                    if cfg["enabled"]:
                        last_run = cfg.get("last_run_at")
                        is_due = False
                        if last_run:
                            try:
                                is_due = parse_dt(str(last_run)) + timedelta(hours=int(cfg["interval_hours"])) <= current
                            except Exception:
                                is_due = True
                        if is_due:
                            run_auto_rolling_updates(force=False)
            except Exception as exc:
                _ensure_runtime_logger().log_throttled(
                    "scheduler:loop_error",
                    "ERROR",
                    "scheduler",
                    "scheduler_loop_error",
                    "Forecast 后台定时调度主循环异常",
                    cooldown_sec=300.0,
                    exc=exc,
                )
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

    def _read_raw_body(self) -> bytes:
        """兼容 Content-Length 与 Transfer-Encoding: chunked 读取完整 HTTP 请求体。"""
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks: list[bytes] = []
            while True:
                line = self.rfile.readline()
                if not line:
                    break
                size_hex = line.split(b";", 1)[0].strip()
                if not size_hex:
                    break
                size = int(size_hex, 16)
                if size == 0:
                    # 吸收末尾空行或 trailer headers
                    while True:
                        trailer = self.rfile.readline()
                        if trailer in (b"", b"\r\n", b"\n"):
                            break
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)  # CRLF
            return b"".join(chunks)
        length = int(self.headers.get("Content-Length") or "0")
        return self.rfile.read(length) if length > 0 else b""

    def handle_mcp_streamable_http(self, method: str) -> None:
        """将 /mcp 与 /api/mcp 请求原样交由官方 MCP SDK StreamableHTTPSessionManager 处理。"""
        parsed = urllib.parse.urlparse(self.path)
        body = self._read_raw_body() if method in {"POST", "PUT", "PATCH"} else b""
        req_headers = [(k, v) for k, v in self.headers.items()]
        client_addr = (str(self.client_address[0]), int(self.client_address[1])) if self.client_address else ("127.0.0.1", 0)
        server_addr = (
            (str(self.server.server_address[0]), int(self.server.server_address[1]))
            if self.server
            else (app_config.get_host(), app_config.get_port("web"))
        )
        try:
            bridge = get_mcp_bridge()
            status, resp_headers, resp_body = bridge.handle_request(
                method=method,
                path=parsed.path,
                query_string=parsed.query,
                headers=req_headers,
                body=body,
                client=client_addr,
                server=server_addr,
            )
        except Exception as exc:
            self.json_response({"jsonrpc": "2.0", "error": {"code": -32603, "message": str(exc)}, "id": None}, 500)
            return
        self.send_response(status)
        has_content_type = False
        content_type_val = ""
        has_encoding = False
        for k, v in resp_headers:
            kl = k.lower()
            if kl in {"content-length", "transfer-encoding", "connection"}:
                continue
            if kl == "content-type":
                has_content_type = True
                content_type_val = v.lower()
            if kl == "content-encoding":
                has_encoding = True
            self.send_header(k, v)
        if not has_content_type and resp_body:
            content_type_val = "application/json; charset=utf-8"
            self.send_header("Content-Type", content_type_val)
        use_gzip = (
            bool(resp_body)
            and len(resp_body) >= 1024
            and not has_encoding
            and "text/event-stream" not in content_type_val
            and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        )
        wire_body = gzip.compress(resp_body, compresslevel=5) if use_gzip else resp_body
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(wire_body)))
        self.end_headers()
        if wire_body:
            self.wfile.write(wire_body)

    def do_OPTIONS(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in MCP_PATHS:
            self.send_response(204)
            self.send_header("Allow", "POST, GET, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID")
            self.end_headers()
            return
        self.send_response(204)
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in MCP_PATHS:
            self.handle_mcp_streamable_http("GET")
            return
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if parsed.path == "/favicon.ico":
                self.send_response(204)
                self.end_headers()
            elif parsed.path in {"/manual", "/docs/manual"}:
                self.serve_manual_file("html", download=False)
            elif parsed.path == "/api/manual/download":
                fmt = str(query.get("format", ["html"])[0] or "html").strip().lower()
                if fmt not in {"html", "pdf"}:
                    raise ValueError("unsupported manual format: expected html or pdf")
                self.serve_manual_file(fmt, download=True)
            elif parsed.path == "/api/health":
                cfg = app_config.get_config()
                self.json_response(
                    {
                        **DB.health(),
                        "workspace": str(cfg.workspace),
                        "runtime": cfg.runtime,
                        "scene": cfg.scene,
                        "host": cfg.host,
                        "port": cfg.get_port("web"),
                        "ports": cfg.ports_dict,
                        "time": now_iso(),
                        "scheduler": "enabled",
                        "mcp": {
                            "sdk": "official-mcp-python-sdk",
                            "transport": "streamable-http",
                            "endpoints": ["/mcp", "/api/mcp"],
                            "tool_prefix": "forecast_",
                        },
                    }
                )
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
                run_id, raw_rows = latest_dispatch_rows(point_id, horizon, object_id, None)
                qmap = _load_point_quantile_map(point_id, horizon)
                rows = enrich_dispatch_rows(raw_rows, quantile_map=qmap) if qmap else raw_rows
                fmt = query.get("format", ["json"])[0].lower()
                if fmt == "csv":
                    cols = [
                        "timestamp", "wind_speed_mps", "temperature_c", "solar_radiation_wm2",
                        "pv_power_kw", "wind_power_kw", "renewable_power_kw",
                        "renewable_p10_kw", "renewable_p90_kw",
                        "load_kw", "load_p10_kw", "load_p90_kw",
                        "net_load_kw", "renewable_penetration_pct", "storage_reserve_kw", "source",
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
                        "quantile_calibrated": bool(qmap),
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
                req_domain = query.get("domain", [None])[0]
                kind = resolve_domain_kind(req_domain, query.get("kind", [None])[0])
                self.json_response({"models": DB.list_models(
                    query.get("point_id", [None])[0],
                    None,
                    query.get("object_id", [None])[0],
                    int(query.get("limit", [100])[0]),
                    horizons=horizons,
                    target_kind=kind,
                    domain=req_domain,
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
            elif parsed.path == "/api/rolling-update/status":
                cfg = get_auto_rolling_config()
                recent = DB.list_model_updates(10)
                self.json_response({"config": cfg, "recent_updates": recent, "generated_at": now_iso()})
            elif parsed.path == "/api/settings":
                safe_settings = {**AUTO_ROLLING_DEFAULTS, **dict(DB.get_settings())}
                if isinstance(safe_settings.get("nwpApiKeys"), dict):
                    safe_settings["nwpApiKeyStatus"] = {k: bool(str(v).strip()) for k, v in safe_settings["nwpApiKeys"].items()}
                    safe_settings.pop("nwpApiKeys", None)
                if isinstance(safe_settings.get("aiAssistantConfig"), dict):
                    ai_copy = dict(safe_settings["aiAssistantConfig"])
                    ai_copy["has_api_key"] = bool(str(ai_copy.pop("api_key", "")).strip())
                    safe_settings["aiAssistantConfig"] = ai_copy
                for k in list(safe_settings.keys()):
                    if k.startswith("aiHistory."):
                        safe_settings.pop(k, None)
                self.json_response({"settings": safe_settings})
            elif parsed.path == "/api/ai/config":
                self.json_response(get_ai_harness().get_public_config())
            elif parsed.path == "/api/ai/stats":
                self.json_response(get_ai_harness().get_runtime_stats())
            elif parsed.path == "/api/ai/history":
                cid = query.get("client_id", [None])[0] or self.headers.get("X-Client-Id")
                self.json_response(
                    get_ai_harness().list_history(
                        keyword=query.get("keyword", [""])[0],
                        limit=int(query.get("limit", [80])[0]),
                        client_id=cid,
                    )
                )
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
            elif parsed.path in {"/runtime-logs", "/runtime-logs.html"}:
                from forecast_pipeline.runtime_log import render_runtime_log_viewer_html
                body = render_runtime_log_viewer_html(
                    module_title="Forecast 运行日志文件 (.log)",
                    api_prefix="/api/runtime-logs",
                    back_url="/logs",
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif parsed.path == "/api/runtime-logs/files":
                rlog = _ensure_runtime_logger()
                self.json_response(rlog.list_files(
                    date_str=query.get("date", [""])[0],
                    name_filter=query.get("name", [""])[0],
                ))
            elif parsed.path == "/api/runtime-logs/read":
                rlog = _ensure_runtime_logger()
                try:
                    lim = int(query.get("limit", ["500"])[0] or 500)
                except (TypeError, ValueError):
                    lim = 500
                try:
                    self.json_response(rlog.read_logs(
                        file_name=query.get("file", [""])[0],
                        date_str=query.get("date", [""])[0],
                        name_filter=query.get("name", [""])[0],
                        level=query.get("level", [""])[0],
                        log_type=query.get("type", [""])[0],
                        keyword=query.get("keyword", [""])[0],
                        limit=lim,
                        order=query.get("order", ["desc"])[0],
                    ))
                except FileNotFoundError as exc:
                    self.json_response({"error": str(exc)}, 404)
            elif parsed.path == "/api/runtime-logs/download":
                rlog = _ensure_runtime_logger()
                try:
                    fpath = rlog.resolve_file_path(query.get("file", [""])[0])
                    data = fpath.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/plain; charset=utf-8")
                    self.send_header("Content-Disposition", f'attachment; filename="{fpath.name}"')
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except FileNotFoundError as exc:
                    self.json_response({"error": str(exc)}, 404)
            elif parsed.path == "/api/runtime-logs/config":
                self.json_response(_ensure_runtime_logger().get_config())
            elif parsed.path == "/api/curtailment-events":
                self.json_response({"events": DB.list_curtailment_events(query.get("point_id", [None])[0], query.get("limit", [100])[0])})
            else:
                self.serve_static(parsed.path)
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            _ensure_runtime_logger().log_throttled(f"http:get:{parsed.path}", "ERROR", "http", "get_500", f"GET {parsed.path} 内部异常", cooldown_sec=15.0, exc=exc)
            self.json_response({"error": str(exc)}, 500)

    def do_PUT(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        payload = self.read_json()
        if payload is None:
            return
        try:
            if parsed.path == "/api/runtime-logs/config":
                if "retention_days" not in payload:
                    raise ValueError("缺少 retention_days 参数")
                self.json_response(_ensure_runtime_logger().set_retention_days(payload["retention_days"]))
                return
            self.json_response({"error": "not found"}, 404)
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            _ensure_runtime_logger().log_throttled(f"http:put:{parsed.path}", "ERROR", "http", "put_500", f"PUT {parsed.path} 内部异常", cooldown_sec=15.0, exc=exc)
            self.json_response({"error": str(exc)}, 500)

    def do_POST(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in MCP_PATHS:
            self.handle_mcp_streamable_http("POST")
            return
        payload = self.read_json()
        if payload is None: return
        try:
            if parsed.path == "/api/ai/config":
                self.json_response(get_ai_harness().save_config(payload))
                return
            elif parsed.path == "/api/ai/test":
                self.json_response(get_ai_harness().test_connection(payload))
                return
            elif parsed.path == "/api/ai/chat":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(
                    get_ai_harness().chat(
                        str(payload.get("message") or ""),
                        session_id=str(payload.get("session_id") or "") or None,
                        context=payload.get("context") if isinstance(payload.get("context"), dict) else None,
                        task_id=str(payload.get("task_id") or "") or None,
                        client_id=cid,
                    )
                )
                return
            elif parsed.path == "/api/ai/steer":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(
                    get_ai_harness().steer_task(
                        str(payload.get("text") or payload.get("message") or ""),
                        task_id=str(payload.get("task_id") or "") or None,
                        client_id=cid,
                    )
                )
                return
            elif parsed.path == "/api/ai/cancel":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(
                    get_ai_harness().cancel_task(
                        task_id=str(payload.get("task_id") or "") or None,
                        client_id=cid,
                    )
                )
                return
            elif parsed.path == "/api/ai/history/clear":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(get_ai_harness().clear_history(client_id=cid))
                return
            elif parsed.path == "/api/ai/approve":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(
                    get_ai_harness().resolve_approval(
                        str(payload.get("approval_id") or ""),
                        approved=bool(payload.get("approved", False)),
                        client_id=cid,
                    )
                )
                return
            elif parsed.path == "/api/ai/session/reset":
                cid = str(payload.get("client_id") or self.headers.get("X-Client-Id") or "").strip() or None
                self.json_response(
                    get_ai_harness().reset_session(
                        str(payload.get("session_id") or "") or None,
                        client_id=cid,
                    )
                )
                return
            elif parsed.path == "/api/rolling-update/run":
                point_ids = payload.get("point_ids") if isinstance(payload.get("point_ids"), list) else None
                if not point_ids and payload.get("point_id"):
                    point_ids = [str(payload["point_id"])]
                res = run_auto_rolling_updates(
                    force=bool(payload.get("force", True)),
                    point_ids=[str(x) for x in point_ids] if point_ids else None,
                    domain=str(payload["domain"]) if payload.get("domain") else None,
                    horizon=str(payload["horizon"]) if payload.get("horizon") else None,
                    guard_mode_override=str(payload["guard_mode"]) if payload.get("guard_mode") else None,
                )
                self.json_response(res)
            elif parsed.path == "/api/ensemble/compare":
                point_id = str(payload.get("point_id") or "P001")
                horizon = str(payload.get("horizon") or "day_ahead")
                domain = str(payload.get("domain") or "all")
                object_id = str(payload["object_id"]) if payload.get("object_id") else None
                strategies = payload.get("strategies") if isinstance(payload.get("strategies"), list) else None
                weights = payload.get("weights") if isinstance(payload.get("weights"), dict) else None
                target_date = str(payload.get("target_date") or "").strip()[:10] or None
                use_local_weather = _parse_optional_bool(payload.get("use_local_weather"))
                is_read_only = not payload.get("save_weights") and not payload.get("publish_ensemble")
                cache_key = f"ens:{point_id}:{horizon}:{domain}:{object_id}:{strategies}:{weights}:{target_date}:{use_local_weather}"
                result = _HOT_CACHE.get(cache_key) if is_read_only else None
                if result is None:
                    result = compare_and_ensemble_models(
                        point_id, horizon, domain, object_id, strategies, weights,
                        target_date=target_date, use_local_weather=use_local_weather,
                    )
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
                use_local_weather = _parse_optional_bool(payload.get("use_local_weather"))
                req_domain = str(payload.get("domain") or "").strip().lower() or None

                def run_one(spec: tuple[str, str]) -> dict[str, object]:
                    point_id, object_id = spec
                    run_id = new_id("FC")
                    DB.create_run(run_id, point_id, kind, horizon, trigger, scheduled_at, object_id, model_id=requested_model_id)
                    if scheduled_at and parse_dt(scheduled_at) > now_dt():
                        return {"run_id": run_id, "object_id": object_id, "model_id": requested_model_id, "status": "accepted"}
                    result = execute_run(
                        run_id, point_id, kind, horizon,
                        model_id=requested_model_id, use_local_weather=use_local_weather, domain=req_domain,
                    )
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
                use_local_weather = _parse_optional_bool(payload.get("use_local_weather"))
                req_domain = str(payload.get("domain") or "").strip().lower() or None
                def train_one(spec: tuple[str | None, str | None]) -> dict[str, object]:
                    point_id, object_id = spec
                    return train_model(
                        point_id,
                        str(payload.get("target_kind", "combined")),
                        str(payload.get("horizon", "day_ahead")),
                        str(payload.get("mode", "offline")),
                        int(payload["window_size"]) if payload.get("window_size") else None,
                        object_id,
                        str(payload.get("strategy", "hybrid_ridge")),
                        use_local_weather=use_local_weather,
                        domain=req_domain,
                    )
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
                use_local_weather = _parse_optional_bool(payload.get("use_local_weather"))
                req_domain = str(payload.get("domain") or "").strip().lower() or None
                eff_guard = str(payload.get("guard_mode") or get_auto_rolling_config().get("guard_mode") or "anti_degrade")
                result = train_model(
                    point_id,
                    str(payload.get("target_kind", "combined")),
                    str(payload.get("horizon", "day_ahead")),
                    "rolling",
                    int(payload.get("window_size", 672)),
                    object_id,
                    str(payload.get("strategy", "hybrid_ridge")),
                    use_local_weather=use_local_weather,
                    domain=req_domain,
                    guard_mode=eff_guard,
                )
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
            elif parsed.path == "/api/nwp-weights/auto":
                self.json_response(
                    optimize_nwp_weights(
                        point_id=str(payload.get("point_id") or "P008"),
                        horizon=str(payload.get("horizon") or "day_ahead"),
                        save=bool(payload.get("save", True)),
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
            elif parsed.path == "/api/runtime-logs/cleanup":
                self.json_response(_ensure_runtime_logger().cleanup_expired(force=True))
            else:
                self.json_response({"error": "not found"}, 404)
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            _ensure_runtime_logger().log_throttled(f"http:post:{parsed.path}", "ERROR", "http", "post_500", f"POST {parsed.path} 内部异常", cooldown_sec=15.0, exc=exc)
            self.json_response({"error": str(exc)}, 500)

    def do_DELETE(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path in MCP_PATHS:
            self.handle_mcp_streamable_http("DELETE")
            return
        try:
            _HOT_CACHE.invalidate()
            if parsed.path.startswith("/api/ai/history/"):
                tid = urllib.parse.unquote(parsed.path.removeprefix("/api/ai/history/")).strip("/")
                query = urllib.parse.parse_qs(parsed.query)
                cid = query.get("client_id", [None])[0] or self.headers.get("X-Client-Id")
                res = get_ai_harness().delete_history(tid, client_id=cid)
                self.json_response(res)
                return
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
        except (ValueError, KeyError) as exc:
            self.json_response({"error": str(exc)}, 400)
        except Exception as exc:
            _ensure_runtime_logger().log_throttled(f"http:delete:{parsed.path}", "ERROR", "http", "delete_500", f"DELETE {parsed.path} 内部异常", cooldown_sec=15.0, exc=exc)
            self.json_response({"error": str(exc)}, 500)

    def serve_manual_file(self, fmt: str, *, download: bool = False) -> None:
        """提供软件说明书在线阅读（HTML）及附件下载（HTML / PDF）。"""
        docs_dir = ROOT / "docs"
        target = docs_dir / ("software-manual.pdf" if fmt == "pdf" else "software-manual.html")
        if not target.is_file():
            self.json_response({"error": f"软件说明书文件尚未生成: {target.name}"}, 404)
            return
        content = target.read_bytes()
        if fmt == "pdf":
            mime = "application/pdf"
            ascii_name = "forecast-software-manual.pdf"
            utf8_name = urllib.parse.quote("南极考察站高比例新能源预测平台-软件说明书.pdf")
            use_gzip = False
        else:
            mime = "text/html; charset=utf-8"
            ascii_name = "forecast-software-manual.html"
            utf8_name = urllib.parse.quote("南极考察站高比例新能源预测平台-软件说明书.html")
            use_gzip = (not download) and len(content) >= 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        body = gzip.compress(content, compresslevel=5) if use_gzip else content
        self.send_response(200)
        self.send_header("Content-Type", mime)
        if download:
            self.send_header(
                "Content-Disposition",
                f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{utf8_name}',
            )
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def serve_static(self, path: str) -> None:
        clean_path = path.rstrip("/") or "/"
        is_spa_route = (
            clean_path == "/"
            or any(clean_path == prefix or clean_path.startswith(prefix + "/") for prefix in SPA_PREFIXES)
            or (clean_path.startswith("/web/") and clean_path.endswith(".html"))
        )
        web_root = WEB.resolve()
        if is_spa_route:
            candidate = (WEB / "portal" / "index.html").resolve()
        elif path.startswith("/web/"):
            rel_part = urllib.parse.unquote(path.removeprefix("/web/")).lstrip("/")
            candidate = (WEB / rel_part).resolve()
        else:
            # 严禁暴露仓库根目录源码/配置/数据库文件，仅白名单允许 /web/ 下静态资源
            self.send_error(404)
            return
        if not candidate.is_relative_to(web_root) or not candidate.is_file():
            self.send_error(404)
            return
        st = candidate.stat()
        etag = f'W/"{st.st_mtime_ns:x}-{st.st_size:x}"'
        if not is_spa_route and self.headers.get("If-None-Match") == etag:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            return
        content = candidate.read_bytes()
        mime = mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
        is_text = mime.startswith("text/") or mime in ("application/javascript", "application/json", "image/svg+xml")
        if mime.startswith("text/") or mime in ("application/javascript", "application/json"):
            mime = f"{mime}; charset=utf-8"
        use_gzip = is_text and len(content) >= 1024 and "gzip" in (self.headers.get("Accept-Encoding") or "").lower()
        body = gzip.compress(content, compresslevel=5) if use_gzip else content
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("ETag", etag)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store" if is_spa_route else "no-cache")
        self.end_headers()
        self.wfile.write(body)


class HighConcurrencyHTTPServer(ThreadingHTTPServer):
    """高并发多线程 HTTP 服务：扩大 TCP 监听积压队列以稳定支撑 ≥50 人独立并发交互。"""

    request_queue_size = 256
    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False


def _maybe_daemonize(
    service_name: str,
    *,
    script: Path,
    argv: list[str],
    cwd: Path,
    log_dir: Path,
    url_hint: str = "",
) -> tuple[bool, list[str]]:
    """优先调用上级公共 web_daemon.py，缺失时平滑回退到前台运行。"""
    import importlib.util

    for candidate in (ROOT.parent / "web_daemon.py", ROOT / "web_daemon.py"):
        if candidate.is_file():
            mod_key = "_codex_web_daemon"
            mod = sys.modules.get(mod_key)
            cached = getattr(mod, "__file__", None) if mod is not None else None
            if mod is None or not cached or Path(cached).resolve() != candidate.resolve():
                spec = importlib.util.spec_from_file_location(mod_key, candidate)
                if spec is not None and spec.loader is not None:
                    loaded = importlib.util.module_from_spec(spec)
                    sys.modules[mod_key] = loaded
                    spec.loader.exec_module(loaded)
                    mod = loaded
            fn = getattr(mod, "maybe_daemonize", None)
            if callable(fn):
                return fn(
                    service_name,
                    script=script,
                    argv=argv,
                    cwd=cwd,
                    log_dir=log_dir,
                    url_hint=url_hint,
                )
    cleaned = [tok for tok in argv if tok not in {"--daemon", "--background", "--foreground"}]
    return False, cleaned


def main(argv: list[str] | None = None) -> None:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    parser = argparse.ArgumentParser(description="Run the local Forecast HMI")
    app_config.add_config_arguments(parser, service="web")
    parser.add_argument("--daemon", "--background", dest="daemon", action="store_true", help="强制转入后台脱离终端运行（关闭窗口不退出）")
    parser.add_argument("--foreground", dest="foreground", action="store_true", help="强制留在前台运行（便于控制台调试）")
    args = parser.parse_args(raw_argv)
    ephemeral_port = args.port == 0
    if ephemeral_port:
        cfg = app_config.configure(
            workspace=getattr(args, "workspace", None),
            runtime=getattr(args, "runtime", None),
            scene=getattr(args, "scene", None),
            host=getattr(args, "host", None),
            port=None,
            service="web",
        )
        bind_port = 0
    else:
        cfg = app_config.apply_cli_config(args, service="web")
        bind_port = cfg.get_port("web")
    url_hint = f"http://{cfg.host}:{bind_port}/" if bind_port else f"http://{cfg.host}/"
    daemonized, _ = _maybe_daemonize(
        "forecast_web",
        script=Path(__file__).resolve(),
        argv=raw_argv,
        cwd=ROOT,
        log_dir=ROOT / "logs",
        url_hint=url_hint,
    )
    if daemonized:
        return
    init_database()
    server = HighConcurrencyHTTPServer((cfg.host, bind_port), Handler)
    web_port = int(server.server_address[1])
    if ephemeral_port and web_port > 0:
        cfg = app_config.configure(
            workspace=getattr(args, "workspace", None),
            runtime=getattr(args, "runtime", None),
            scene=getattr(args, "scene", None),
            host=getattr(args, "host", None),
            port=web_port,
            service="web",
        )
    scheduler = SchedulerThread()
    scheduler.start()
    # 启动即预热官方 MCP Streamable HTTP 桥接器，消除首个 MCP 请求冷启动延迟
    threading.Thread(target=get_mcp_bridge, name="forecast-mcp-warmup", daemon=True).start()
    print(f"Forecast Workspace: {cfg.workspace} | Runtime: {cfg.runtime} | Scene: {cfg.scene}")
    print(f"Forecast HMI: http://{cfg.host}:{web_port}/")
    print(f"Forecast MCP (Streamable HTTP): http://{cfg.host}:{web_port}/mcp (alias: /api/mcp)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping Forecast HMI")
    finally:
        close_ai_harness()
        close_mcp_bridge()
        scheduler.stop_event.set(); server.server_close()


if __name__ != "__main__":
    # 被外部模块（如 MCP Server、train_model 或单元测试）导入时按当前生效配置自动初始化三库
    init_database()

if __name__ == "__main__":
    main()
