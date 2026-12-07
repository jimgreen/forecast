"""南极考察站新能源预测平台 · 三库物理分仓 SQLite3 持久化与 RTDB Native 适配层。

按三大专业域物理拆分存储并原生支持 RTDB（storage_format='native'）读写，路径统一由
``forecast_pipeline.config`` 按 ``<workspace>/<scene>/sqldb/forecast/`` 推导：
- 新能源预测数据库：``renewgen.db``
- 负荷预测数据库  ：``load.db``
- 气象预测数据库  ：``weather.db``

运行时通过 SQLite ATTACH DATABASE + 非持久化 TEMP VIEW 保持跨库查询一致，
外部通过 RTDB 直接修改任一分库物理表后，预测后端与 Web 界面即可零延迟实时读取。
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import weakref
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Iterator, Mapping, Sequence

from . import config as app_config
from .rtdb_catalog import (
    ensure_rtdb_catalog,
    read_rtdb_catalog,
    rtdb_delete_rows,
    rtdb_select_rows,
    rtdb_upsert_rows,
)

SCHEMA_VERSION = 9
UTC_FORMAT = "%Y-%m-%dT%H:%M:%S.%fZ"


def _resolve_default_paths(
    cfg: app_config.RuntimeConfig | None = None,
) -> tuple[Path, Path, Path, Path, Path]:
    """根据当前运行配置（未显式覆盖路径时兼容环境变量）解析三库默认路径。"""
    active = cfg if cfg is not None else app_config.get_config()
    if active.path_overridden:
        db_dir = active.forecast_db_dir
        renewgen = active.renewgen_db_path
        load = active.load_db_path
        weather = active.weather_db_path
        default_db = renewgen
    else:
        db_dir = Path(os.environ.get("FORECAST_DB_DIR", str(active.forecast_db_dir)))
        renewgen = Path(os.environ.get("FORECAST_RENEWGEN_DB_PATH", str(db_dir / "renewgen.db")))
        load = Path(os.environ.get("FORECAST_LOAD_DB_PATH", str(db_dir / "load.db")))
        weather = Path(os.environ.get("FORECAST_WEATHER_DB_PATH", str(db_dir / "weather.db")))
        default_db = Path(os.environ.get("FORECAST_DB_PATH", str(renewgen)))
    return db_dir, renewgen, load, weather, default_db


DEFAULT_DB_DIR: Path
DEFAULT_RENEWGEN_DB_PATH: Path
DEFAULT_LOAD_DB_PATH: Path
DEFAULT_WEATHER_DB_PATH: Path
# 向后兼容单路径配置与测试 monkeypatch（默认与 renewgen.db 一致）
DEFAULT_DB_PATH: Path


def _sync_default_paths(cfg: app_config.RuntimeConfig | None = None) -> None:
    """在运行时工作区或场景配置更新时同步模块级默认三库路径。"""
    global DEFAULT_DB_DIR, DEFAULT_RENEWGEN_DB_PATH, DEFAULT_LOAD_DB_PATH, DEFAULT_WEATHER_DB_PATH, DEFAULT_DB_PATH
    (
        DEFAULT_DB_DIR,
        DEFAULT_RENEWGEN_DB_PATH,
        DEFAULT_LOAD_DB_PATH,
        DEFAULT_WEATHER_DB_PATH,
        DEFAULT_DB_PATH,
    ) = _resolve_default_paths(cfg)


_sync_default_paths()
app_config.register_config_listener(_sync_default_paths)


def utc_now() -> str:
    return datetime.now(timezone.utc).strftime(UTC_FORMAT)


def _explicit_bool(value: object) -> bool:
    """解析显式布尔标志，避免将字符串 ``"false"`` 误判为 True。"""
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "y", "on"}
    return bool(value)


def _float_or_none(value: object) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _is_sqlite_busy_error(exc: BaseException) -> bool:
    """判断异常是否为 SQLite 并发锁冲突（SQLITE_BUSY / database is locked）。"""
    if not isinstance(exc, sqlite3.OperationalError):
        return False
    msg = str(exc).lower()
    return ("locked" in msg) or ("busy" in msg)


def _run_sqlite_write_with_retry(
    fn,
    *,
    max_attempts: int = 6,
    base_delay: float = 0.05,
    max_delay: float = 0.5,
):
    """对 SQLite 写事务执行轻量指数退避重试，缓解跨进程瞬时 SQLITE_BUSY / locked。"""
    delay = base_delay
    for attempt in range(max(1, int(max_attempts))):
        try:
            return fn()
        except sqlite3.OperationalError as exc:
            if not _is_sqlite_busy_error(exc) or attempt + 1 >= max_attempts:
                raise
            time.sleep(min(delay, max_delay))
            delay = min(delay * 2.0, max_delay)


# ==================== 1. 新能源预测数据库（renewgen.db） ====================
RENEWGEN_SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forecast_points (
    point_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    point_type TEXT NOT NULL DEFAULT 'custom',
    scope_level TEXT NOT NULL DEFAULT 'grid',
    domain TEXT NOT NULL DEFAULT 'mixed',
    parent_point_id TEXT,
    weather_point_id TEXT,
    latitude REAL,
    longitude REAL,
    pv_capacity_kw REAL NOT NULL DEFAULT 0,
    wind_capacity_kw REAL NOT NULL DEFAULT 0,
    load_capacity_kw REAL NOT NULL DEFAULT 0,
    objects_json TEXT NOT NULL DEFAULT '["pv", "wind", "load"]',
    device_ids_json TEXT NOT NULL DEFAULT '[]',
    samp_point_id TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    model_name TEXT NOT NULL DEFAULT 'Ridge 15分钟基线',
    weather_source TEXT NOT NULL DEFAULT '本地采集 + Open-Meteo',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forecast_objects (
    object_id TEXT PRIMARY KEY,
    point_id TEXT NOT NULL,
    object_name TEXT NOT NULL,
    object_type TEXT NOT NULL CHECK(object_type IN ('grid', 'group', 'plant', 'unit', 'point')),
    technology TEXT NOT NULL DEFAULT 'mixed' CHECK(technology IN ('wind', 'pv', 'mixed', 'load', 'weather', 'unknown')),
    parent_object_id TEXT,
    capacity_kw REAL NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id),
    FOREIGN KEY(parent_object_id) REFERENCES forecast_objects(object_id)
);
CREATE TABLE IF NOT EXISTS forecast_runs (
    run_id TEXT PRIMARY KEY,
    point_id TEXT,
    object_id TEXT,
    forecast_kind TEXT NOT NULL CHECK(forecast_kind IN ('weather', 'energy', 'combined')),
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    trigger_type TEXT NOT NULL DEFAULT 'manual' CHECK(trigger_type IN ('manual', 'scheduled', 'api', 'seed')),
    model_id TEXT,
    model_name TEXT,
    scheduled_at TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL CHECK(status IN ('accepted', 'running', 'success', 'failed')),
    rows_written INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS renewgen_measurements (
    point_id TEXT NOT NULL,
    timestamp_utc TEXT NOT NULL,
    pv_power_kw REAL,
    wind_power_kw REAL,
    renewable_power_kw REAL,
    pv_available_power_kw REAL,
    wind_available_power_kw REAL,
    pv_curtailment_kw REAL,
    wind_curtailment_kw REAL,
    curtailment_flag INTEGER NOT NULL DEFAULT 0 CHECK(curtailment_flag IN (0, 1)),
    curtailment_reason TEXT,
    source TEXT NOT NULL,
    quality_code TEXT NOT NULL DEFAULT 'valid',
    is_realtime INTEGER NOT NULL DEFAULT 0 CHECK(is_realtime IN (0, 1)),
    received_at TEXT NOT NULL,
    PRIMARY KEY(point_id, timestamp_utc, source),
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS renewgen_forecasts (
    run_id TEXT NOT NULL,
    point_id TEXT NOT NULL,
    issued_at_utc TEXT NOT NULL,
    target_time_utc TEXT NOT NULL,
    horizon TEXT NOT NULL,
    pv_power_kw REAL,
    wind_power_kw REAL,
    renewable_power_kw REAL,
    pv_available_power_kw REAL,
    wind_available_power_kw REAL,
    prediction_basis TEXT NOT NULL DEFAULT 'available_power',
    model_name TEXT NOT NULL,
    quality_score REAL,
    PRIMARY KEY(run_id, target_time_utc),
    FOREIGN KEY(run_id) REFERENCES forecast_runs(run_id),
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS forecast_tasks (
    task_id TEXT PRIMARY KEY,
    point_id TEXT NOT NULL,
    forecast_kind TEXT NOT NULL CHECK(forecast_kind IN ('weather', 'energy', 'combined')),
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    schedule_time TEXT,
    timezone TEXT NOT NULL DEFAULT 'Pacific/Auckland',
    updated_at TEXT NOT NULL,
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS model_registry (
    model_id TEXT PRIMARY KEY,
    model_name TEXT NOT NULL,
    model_type TEXT NOT NULL,
    target_kind TEXT NOT NULL CHECK(target_kind IN ('weather', 'energy', 'combined')),
    domain TEXT NOT NULL DEFAULT '',
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    point_id TEXT,
    object_id TEXT,
    version TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('training', 'active', 'retired', 'failed')),
    artifact_path TEXT,
    hyperparams_json TEXT NOT NULL DEFAULT '{}',
    metrics_json TEXT NOT NULL DEFAULT '{}',
    trained_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id),
    FOREIGN KEY(object_id) REFERENCES forecast_objects(object_id)
);
CREATE TABLE IF NOT EXISTS training_runs (
    training_id TEXT PRIMARY KEY,
    model_id TEXT,
    point_id TEXT,
    object_id TEXT,
    target_kind TEXT NOT NULL CHECK(target_kind IN ('weather', 'energy', 'combined')),
    domain TEXT NOT NULL DEFAULT '',
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    training_mode TEXT NOT NULL CHECK(training_mode IN ('offline', 'rolling')),
    window_size INTEGER,
    sample_count INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL CHECK(status IN ('accepted', 'running', 'success', 'failed')),
    metrics_json TEXT NOT NULL DEFAULT '{}',
    error_message TEXT,
    FOREIGN KEY(model_id) REFERENCES model_registry(model_id),
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id),
    FOREIGN KEY(object_id) REFERENCES forecast_objects(object_id)
);
CREATE TABLE IF NOT EXISTS model_updates (
    update_id TEXT PRIMARY KEY,
    model_id TEXT NOT NULL,
    point_id TEXT,
    object_id TEXT,
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    update_strategy TEXT NOT NULL CHECK(update_strategy IN ('rolling_window', 'incremental', 'retrain')),
    window_size INTEGER,
    sample_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('accepted', 'success', 'failed')),
    created_at TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    FOREIGN KEY(model_id) REFERENCES model_registry(model_id),
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id),
    FOREIGN KEY(object_id) REFERENCES forecast_objects(object_id)
);
CREATE TABLE IF NOT EXISTS forecast_schedules (
    schedule_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    point_ids_json TEXT NOT NULL DEFAULT '[]',
    object_ids_json TEXT NOT NULL DEFAULT '[]',
    forecast_kind TEXT NOT NULL CHECK(forecast_kind IN ('weather', 'energy', 'combined')),
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    cadence_minutes INTEGER NOT NULL DEFAULT 1440,
    next_run_at TEXT,
    last_run_at TEXT,
    last_run_id TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forecast_evaluations (
    evaluation_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    point_id TEXT,
    object_id TEXT,
    forecast_kind TEXT NOT NULL CHECK(forecast_kind IN ('weather', 'energy', 'combined')),
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    window_start TEXT,
    window_end TEXT,
    sample_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK(status IN ('pending', 'success', 'failed')),
    mae REAL,
    rmse REAL,
    bias REAL,
    nmae REAL,
    coverage REAL,
    metrics_json TEXT NOT NULL DEFAULT '{}',
    evaluated_at TEXT NOT NULL,
    FOREIGN KEY(run_id) REFERENCES forecast_runs(run_id),
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS curtailment_events (
    event_id TEXT PRIMARY KEY,
    point_id TEXT NOT NULL,
    object_id TEXT,
    start_time_utc TEXT NOT NULL,
    end_time_utc TEXT NOT NULL,
    technology TEXT NOT NULL CHECK(technology IN ('wind', 'pv', 'mixed', 'unknown')),
    available_power_kw REAL,
    measured_power_kw REAL,
    curtailed_power_kw REAL,
    reason TEXT,
    source TEXT NOT NULL DEFAULT 'local',
    created_at TEXT NOT NULL,
    FOREIGN KEY(point_id) REFERENCES forecast_points(point_id)
);
CREATE TABLE IF NOT EXISTS ensemble_weights (
    point_id TEXT NOT NULL,
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    domain TEXT NOT NULL DEFAULT 'all',
    strategy TEXT NOT NULL,
    weight REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(point_id, horizon, domain, strategy)
);
CREATE TABLE IF NOT EXISTS ensemble_comparisons (
    point_id TEXT NOT NULL,
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    domain TEXT NOT NULL DEFAULT 'all',
    target_date TEXT NOT NULL,
    strategy TEXT NOT NULL,
    mae REAL,
    rmse REAL,
    bias REAL,
    nmae REAL,
    r2 REAL,
    pass_rate REAL,
    weight REAL,
    sample_count INTEGER NOT NULL DEFAULT 0,
    evaluated_at TEXT NOT NULL,
    PRIMARY KEY(point_id, horizon, domain, target_date, strategy)
);
CREATE INDEX IF NOT EXISTS idx_renewgen_meas_point_time ON renewgen_measurements(point_id, timestamp_utc);
CREATE INDEX IF NOT EXISTS idx_renewgen_meas_norm_ts ON renewgen_measurements(point_id, substr(replace(timestamp_utc, ' ', 'T'), 1, 19));
CREATE INDEX IF NOT EXISTS idx_renewgen_fc_point_target ON renewgen_forecasts(point_id, target_time_utc);
CREATE INDEX IF NOT EXISTS idx_renewgen_fc_norm_ts ON renewgen_forecasts(point_id, horizon, substr(replace(target_time_utc, ' ', 'T'), 1, 19));
CREATE INDEX IF NOT EXISTS idx_runs_point_started ON forecast_runs(point_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_lookup_latest ON forecast_runs(point_id, horizon, status, finished_at DESC, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_object_started ON forecast_runs(object_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_models_point_horizon ON model_registry(point_id, horizon, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_models_object_horizon ON model_registry(object_id, horizon, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_training_started ON training_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_schedule_next_run ON forecast_schedules(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_eval_run ON forecast_evaluations(run_id, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_point_object ON forecast_evaluations(point_id, object_id, evaluated_at DESC);
CREATE INDEX IF NOT EXISTS idx_curtailment_point_time ON curtailment_events(point_id, start_time_utc);
CREATE INDEX IF NOT EXISTS idx_ens_cmp_lookup ON ensemble_comparisons(point_id, horizon, domain, target_date);
"""

# ==================== 2. 负荷预测数据库（load.db） ====================
LOAD_SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS load_measurements (
    point_id TEXT NOT NULL,
    timestamp_utc TEXT NOT NULL,
    load_kw REAL,
    source TEXT NOT NULL,
    quality_code TEXT NOT NULL DEFAULT 'valid',
    is_realtime INTEGER NOT NULL DEFAULT 0 CHECK(is_realtime IN (0, 1)),
    received_at TEXT NOT NULL,
    PRIMARY KEY(point_id, timestamp_utc, source)
);
CREATE TABLE IF NOT EXISTS load_forecasts (
    run_id TEXT NOT NULL,
    point_id TEXT NOT NULL,
    issued_at_utc TEXT NOT NULL,
    target_time_utc TEXT NOT NULL,
    horizon TEXT NOT NULL,
    load_kw REAL,
    model_name TEXT NOT NULL,
    quality_score REAL,
    PRIMARY KEY(run_id, target_time_utc)
);
CREATE INDEX IF NOT EXISTS idx_load_meas_point_time ON load_measurements(point_id, timestamp_utc);
CREATE INDEX IF NOT EXISTS idx_load_meas_norm_ts ON load_measurements(point_id, substr(replace(timestamp_utc, ' ', 'T'), 1, 19));
CREATE INDEX IF NOT EXISTS idx_load_fc_point_target ON load_forecasts(point_id, target_time_utc);
CREATE INDEX IF NOT EXISTS idx_load_fc_norm_ts ON load_forecasts(point_id, horizon, substr(replace(target_time_utc, ' ', 'T'), 1, 19));
"""

# ==================== 3. 气象预测数据库（weather.db） ====================
WEATHER_SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS weather_observations (
    point_id TEXT NOT NULL,
    timestamp_utc TEXT NOT NULL,
    wind_speed_mps REAL,
    temperature_c REAL,
    solar_radiation_wm2 REAL,
    source TEXT NOT NULL,
    quality_code TEXT NOT NULL DEFAULT 'valid',
    is_realtime INTEGER NOT NULL DEFAULT 0 CHECK(is_realtime IN (0, 1)),
    received_at TEXT NOT NULL,
    PRIMARY KEY(point_id, timestamp_utc, source)
);
CREATE TABLE IF NOT EXISTS weather_forecasts (
    run_id TEXT NOT NULL,
    point_id TEXT NOT NULL,
    issued_at_utc TEXT NOT NULL,
    target_time_utc TEXT NOT NULL,
    horizon TEXT NOT NULL,
    wind_speed_mps REAL,
    temperature_c REAL,
    solar_radiation_wm2 REAL,
    source TEXT NOT NULL,
    model_name TEXT NOT NULL,
    quality_score REAL,
    PRIMARY KEY(run_id, target_time_utc)
);
CREATE TABLE IF NOT EXISTS nwp_sources (
    source_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    provider TEXT NOT NULL,
    model_name TEXT NOT NULL,
    endpoint TEXT,
    refresh_minutes INTEGER NOT NULL DEFAULT 60,
    variables_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'unknown',
    last_sync_at TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS nwp_forecasts (
    source_id TEXT NOT NULL,
    point_id TEXT NOT NULL,
    issued_at_utc TEXT NOT NULL,
    target_time_utc TEXT NOT NULL,
    horizon TEXT NOT NULL CHECK(horizon IN ('hour_ahead', 'ultrashort', 'day_ahead', 'week_ahead')),
    wind_speed_mps REAL,
    temperature_c REAL,
    solar_radiation_wm2 REAL,
    quality_score REAL,
    received_at TEXT NOT NULL,
    PRIMARY KEY(source_id, point_id, issued_at_utc, target_time_utc),
    FOREIGN KEY(source_id) REFERENCES nwp_sources(source_id)
);
CREATE INDEX IF NOT EXISTS idx_weather_obs_point_time ON weather_observations(point_id, timestamp_utc);
CREATE INDEX IF NOT EXISTS idx_weather_obs_norm_ts ON weather_observations(point_id, substr(replace(timestamp_utc, ' ', 'T'), 1, 19));
CREATE INDEX IF NOT EXISTS idx_weather_fc_point_target ON weather_forecasts(point_id, target_time_utc);
CREATE INDEX IF NOT EXISTS idx_weather_fc_norm_ts ON weather_forecasts(point_id, horizon, substr(replace(target_time_utc, ' ', 'T'), 1, 19));
CREATE INDEX IF NOT EXISTS idx_nwp_fc_point_target ON nwp_forecasts(point_id, target_time_utc);
"""

# 仅存在于当前 SQLite 连接内存中的兼容联合视图，不落盘，不污染 RTDB 目录
TEMP_UNIFIED_VIEWS_SQL = """
CREATE TEMP VIEW IF NOT EXISTS energy_forecasts AS
SELECT r.run_id, r.point_id, r.issued_at_utc, r.target_time_utc, r.horizon,
       r.pv_power_kw, r.wind_power_kw, l.load_kw,
       r.pv_available_power_kw, r.wind_available_power_kw,
       r.prediction_basis, r.model_name, r.quality_score
FROM main.renewgen_forecasts r
LEFT JOIN load_db.load_forecasts l
  ON l.run_id = r.run_id AND l.target_time_utc = r.target_time_utc
UNION ALL
SELECT l.run_id, l.point_id, l.issued_at_utc, l.target_time_utc, l.horizon,
       NULL AS pv_power_kw, NULL AS wind_power_kw, l.load_kw,
       NULL AS pv_available_power_kw, NULL AS wind_available_power_kw,
       'load_forecast' AS prediction_basis, l.model_name, l.quality_score
FROM load_db.load_forecasts l
LEFT JOIN main.renewgen_forecasts r
  ON r.run_id = l.run_id AND r.target_time_utc = l.target_time_utc
WHERE r.run_id IS NULL;

CREATE TEMP VIEW IF NOT EXISTS energy_measurements AS
SELECT r.point_id, r.timestamp_utc, r.pv_power_kw, r.wind_power_kw, l.load_kw,
       r.pv_available_power_kw, r.wind_available_power_kw,
       r.pv_curtailment_kw, r.wind_curtailment_kw,
       r.curtailment_flag, r.curtailment_reason,
       r.source, r.quality_code, r.is_realtime, r.received_at
FROM main.renewgen_measurements r
LEFT JOIN load_db.load_measurements l
  ON l.point_id = r.point_id AND l.timestamp_utc = r.timestamp_utc AND l.source = r.source
UNION ALL
SELECT l.point_id, l.timestamp_utc, NULL AS pv_power_kw, NULL AS wind_power_kw, l.load_kw,
       NULL AS pv_available_power_kw, NULL AS wind_available_power_kw,
       NULL AS pv_curtailment_kw, NULL AS wind_curtailment_kw,
       0 AS curtailment_flag, NULL AS curtailment_reason,
       l.source, l.quality_code, l.is_realtime, l.received_at
FROM load_db.load_measurements l
LEFT JOIN main.renewgen_measurements r
  ON r.point_id = l.point_id AND r.timestamp_utc = l.timestamp_utc AND r.source = l.source
WHERE r.point_id IS NULL;
"""


def _close_conn_set(conns: set[sqlite3.Connection], lock: threading.Lock) -> None:
    with lock:
        snapshot = list(conns)
        conns.clear()
    for c in snapshot:
        try:
            c.close()
        except Exception:
            pass


class ForecastDB:
    """南极新能源预测三库分仓仓储（renewgen.db / load.db / weather.db + RTDB Native）。"""

    def __init__(
        self,
        path: str | Path | None = None,
        *,
        renewgen_path: str | Path | None = None,
        load_path: str | Path | None = None,
        weather_path: str | Path | None = None,
    ) -> None:
        if renewgen_path is not None or load_path is not None or weather_path is not None:
            base_renew = Path(renewgen_path) if renewgen_path is not None else (Path(path) if path is not None else DEFAULT_RENEWGEN_DB_PATH)
            self.renewgen_path = base_renew
            self.load_path = Path(load_path) if load_path is not None else DEFAULT_LOAD_DB_PATH
            self.weather_path = Path(weather_path) if weather_path is not None else DEFAULT_WEATHER_DB_PATH
        elif path is not None or DEFAULT_DB_PATH != DEFAULT_RENEWGEN_DB_PATH:
            base = Path(path) if path is not None else Path(DEFAULT_DB_PATH)
            self.renewgen_path = base
            if base.name.lower() == "renewgen.db":
                self.load_path = base.with_name("load.db")
                self.weather_path = base.with_name("weather.db")
            else:
                self.load_path = base.with_name(f"{base.stem}_load.db")
                self.weather_path = base.with_name(f"{base.stem}_weather.db")
        else:
            self.renewgen_path = DEFAULT_RENEWGEN_DB_PATH
            self.load_path = DEFAULT_LOAD_DB_PATH
            self.weather_path = DEFAULT_WEATHER_DB_PATH

        # 保持向后兼容属性
        self.path = self.renewgen_path
        self.db_paths: dict[str, Path] = {
            "renewgen": self.renewgen_path,
            "load": self.load_path,
            "weather": self.weather_path,
        }
        # 线程局部长连接复用池：避免同一线程高频重复 sqlite3.connect / ATTACH / 重建 TEMP VIEW
        self._local = threading.local()
        self._conns_lock = threading.Lock()
        self._all_conns: set[sqlite3.Connection] = set()
        self._finalizer = weakref.finalize(self, _close_conn_set, self._all_conns, self._conns_lock)

    def resolve_db_path(self, db_key: str) -> Path:
        key = str(db_key or "").strip().lower()
        if key not in self.db_paths:
            raise ValueError(f"不支持的分库标识：{db_key!r}，可选：renewgen / load / weather")
        return self.db_paths[key]

    @staticmethod
    def _init_single_db(
        db_path: Path,
        schema_sql: str,
        rtdb_eng_name: str,
        rtdb_chn_name: str,
    ) -> None:
        db_path.parent.mkdir(parents=True, exist_ok=True)

        def _do_init() -> None:
            conn = sqlite3.connect(db_path, timeout=30)
            conn.row_factory = sqlite3.Row
            try:
                conn.execute("PRAGMA foreign_keys = ON")
                conn.execute("PRAGMA busy_timeout = 30000")
                conn.executescript(schema_sql)
                conn.execute("PRAGMA journal_mode = WAL")
                conn.execute("PRAGMA synchronous = NORMAL")
                with conn:
                    conn.execute("BEGIN IMMEDIATE")
                    ensure_rtdb_catalog(conn, rtdb_eng_name, rtdb_chn_name)
            finally:
                conn.close()

        _run_sqlite_write_with_retry(_do_init)

    def _ensure_attached(self, conn: sqlite3.Connection) -> None:
        self.load_path.parent.mkdir(parents=True, exist_ok=True)
        self.weather_path.parent.mkdir(parents=True, exist_ok=True)
        conn.execute("ATTACH DATABASE ? AS load_db", (str(self.load_path),))
        conn.execute("ATTACH DATABASE ? AS weather_db", (str(self.weather_path),))
        for stmt in TEMP_UNIFIED_VIEWS_SQL.strip().split(";"):
            clean = stmt.strip()
            if clean:
                conn.execute(clean)

    def _open_attached_connection(self) -> sqlite3.Connection:
        self.renewgen_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.renewgen_path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 30000")
        self._ensure_attached(conn)
        with self._conns_lock:
            self._all_conns.add(conn)
        return conn

    def close(self) -> None:
        """主动关闭全部线程局部缓存连接，释放文件句柄。"""
        _close_conn_set(self._all_conns, self._conns_lock)
        if hasattr(self._local, "conn"):
            self._local.conn = None
            self._local.depth = 0

    @contextmanager
    def connection(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        conn: sqlite3.Connection | None = getattr(self._local, "conn", None)
        depth: int = getattr(self._local, "depth", 0)
        if conn is not None:
            try:
                conn.execute("SELECT 1")
            except sqlite3.Error:
                with self._conns_lock:
                    self._all_conns.discard(conn)
                try:
                    conn.close()
                except Exception:
                    pass
                conn = None
                depth = 0
        if conn is None:
            conn = self._open_attached_connection()
            self._local.conn = conn
            depth = 0
        if write and depth == 0 and not conn.in_transaction:
            # 写事务显式使用 BEGIN IMMEDIATE，避免 DEFERRED 读升写绕过 busy_timeout 瞬间撞锁
            _run_sqlite_write_with_retry(lambda: conn.execute("BEGIN IMMEDIATE"))
        self._local.depth = depth + 1
        try:
            yield conn
            if self._local.depth == 1:
                conn.commit()
        except Exception:
            if self._local.depth == 1:
                try:
                    conn.rollback()
                except sqlite3.Error:
                    pass
            raise
        finally:
            self._local.depth = max(0, getattr(self._local, "depth", 1) - 1)

    def _run_write(self, fn):
        """在 BEGIN IMMEDIATE 写事务内执行操作，遇到跨库/跨进程 SQLITE_BUSY 自动回滚并退避重试。"""
        def _attempt():
            with self.connection(write=True) as conn:
                return fn(conn)

        return _run_sqlite_write_with_retry(_attempt)

    def initialize(self) -> None:
        """初始化三大专业 SQLite3 数据库，执行兼容列迁移，并同步各自 RTDB Native 目录。"""
        self._init_single_db(self.renewgen_path, RENEWGEN_SCHEMA_SQL, "renewgen", "新能源预测数据库")
        self._init_single_db(self.load_path, LOAD_SCHEMA_SQL, "load", "负荷预测数据库")
        self._init_single_db(self.weather_path, WEATHER_SCHEMA_SQL, "weather", "气象预测数据库")
        # 兼容升级既有 renewgen.db：补齐预测点关联设备/SAMP 列及预测运行使用模型追溯列，并同步刷新 RTDB 目录
        def _migrate_renewgen() -> None:
            migrated = False
            conn_rg = sqlite3.connect(self.renewgen_path, timeout=30)
            try:
                conn_rg.execute("PRAGMA busy_timeout = 30000")
                pt_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(forecast_points)").fetchall()}
                run_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(forecast_runs)").fetchall()}
                mdl_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(model_registry)").fetchall()}
                tr_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(training_runs)").fetchall()}
                need_alter = (
                    "device_ids_json" not in pt_cols
                    or "samp_point_id" not in pt_cols
                    or "model_id" not in run_cols
                    or "model_name" not in run_cols
                    or "domain" not in mdl_cols
                    or "domain" not in tr_cols
                )
                if need_alter:
                    with conn_rg:
                        conn_rg.execute("BEGIN IMMEDIATE")
                        pt_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(forecast_points)").fetchall()}
                        if "device_ids_json" not in pt_cols:
                            conn_rg.execute("ALTER TABLE forecast_points ADD COLUMN device_ids_json TEXT NOT NULL DEFAULT '[]'")
                            migrated = True
                        if "samp_point_id" not in pt_cols:
                            conn_rg.execute("ALTER TABLE forecast_points ADD COLUMN samp_point_id TEXT NOT NULL DEFAULT ''")
                            migrated = True
                        run_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(forecast_runs)").fetchall()}
                        if "model_id" not in run_cols:
                            conn_rg.execute("ALTER TABLE forecast_runs ADD COLUMN model_id TEXT")
                            migrated = True
                        if "model_name" not in run_cols:
                            conn_rg.execute("ALTER TABLE forecast_runs ADD COLUMN model_name TEXT")
                            migrated = True
                        mdl_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(model_registry)").fetchall()}
                        if "domain" not in mdl_cols:
                            conn_rg.execute("ALTER TABLE model_registry ADD COLUMN domain TEXT NOT NULL DEFAULT ''")
                            migrated = True
                        tr_cols = {row[1] for row in conn_rg.execute("PRAGMA table_info(training_runs)").fetchall()}
                        if "domain" not in tr_cols:
                            conn_rg.execute("ALTER TABLE training_runs ADD COLUMN domain TEXT NOT NULL DEFAULT ''")
                            migrated = True
                        if migrated:
                            ensure_rtdb_catalog(conn_rg, "renewgen", "新能源预测数据库")
            finally:
                conn_rg.close()

        _run_sqlite_write_with_retry(_migrate_renewgen)

        def _write_meta(conn: sqlite3.Connection) -> None:
            conn.execute(
                "INSERT INTO schema_meta(key, value) VALUES('schema_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (str(SCHEMA_VERSION),),
            )
            conn.execute(
                "INSERT INTO schema_meta(key, value) VALUES('db_layout', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (
                    json.dumps(
                        {
                            "renewgen": str(self.renewgen_path),
                            "load": str(self.load_path),
                            "weather": str(self.weather_path),
                            "rtdb": "native",
                        },
                        ensure_ascii=False,
                    ),
                ),
            )

        self._run_write(_write_meta)

    # ==================== RTDB 标准化读写接口 ====================
    def rtdb_catalog(self, db_key: str | None = None) -> dict[str, Any]:
        """读取三库（或单库）的 RTDB Native 目录清单。"""
        if db_key:
            return read_rtdb_catalog(self.resolve_db_path(db_key))
        return {
            "storage_format": "native",
            "databases": {k: read_rtdb_catalog(p) for k, p in self.db_paths.items()},
        }

    def rtdb_read(
        self,
        db_key: str,
        table_name: str,
        *,
        filters: Mapping[str, Any] | None = None,
        columns: Sequence[str] | None = None,
        order_by: str | None = None,
        limit: int = 200,
        offset: int = 0,
    ) -> dict[str, Any]:
        """通过 RTDB 目录定义读取指定分库表数据。"""
        return rtdb_select_rows(
            self.resolve_db_path(db_key),
            table_name,
            filters=filters,
            columns=columns,
            order_by=order_by,
            limit=limit,
            offset=offset,
        )

    def rtdb_upsert(self, db_key: str, table_name: str, rows: Iterable[Mapping[str, Any]]) -> int:
        """通过 RTDB 主键定义写入/更新指定分库表数据。"""
        return rtdb_upsert_rows(self.resolve_db_path(db_key), table_name, rows)

    def rtdb_delete(self, db_key: str, table_name: str, keys: Iterable[Mapping[str, Any]]) -> int:
        """通过 RTDB 主键定义删除指定分库表数据。"""
        return rtdb_delete_rows(self.resolve_db_path(db_key), table_name, keys)

    # ==================== 业务基础数据初始化 ====================
    def seed_defaults(self) -> None:
        now = utc_now()
        # 南极考察站高比例新能源微电网：多地点气象点 + 全网/组合/单机独立新能源与负荷预测点
        points = [
            ("P001", "秦岭站全网综合微网", "全网风光储", "grid", "mixed", None, "P008", -74.9369, 163.7145, 120, 80, 260, 1, "Ridge 15分钟基线", "气象预测输入 (P008)"),
            ("P002", "恩克斯堡北坡风机群", "风电组合", "group", "renewable", "P001", "P009", -74.9312, 163.7220, 0, 420, 0, 1, "hefty NWP + PV model", "气象预测输入 (P009)"),
            ("P003", "秦岭站全网总负荷", "全网负荷", "grid", "load", None, "P008", -74.9385, 163.7110, 0, 0, 260, 1, "OpenSTEF probabilistic", "气象预测输入 (P008)"),
            ("P004", "北坡 1# 风机 WT-001", "风电单机", "unit", "renewable", "P002", "P009", -74.9308, 163.7235, 0, 140, 0, 1, "Ridge 15分钟基线", "气象预测输入 (P009)"),
            ("P005", "站区光伏阵列 PV-001", "光伏单机", "unit", "renewable", "P001", "P008", -74.9365, 163.7152, 120, 0, 0, 1, "Quartz Solar", "气象预测输入 (P008)"),
            ("P006", "科研与生活区负荷组", "负荷组合", "group", "load", "P003", "P008", -74.9382, 163.7120, 0, 0, 150, 1, "loadforecasting", "气象预测输入 (P008)"),
            ("P007", "供暖与制淡主机负荷", "负荷单机", "unit", "load", "P006", "P008", -74.9389, 163.7104, 0, 0, 65, 1, "Ridge 15分钟基线", "气象预测输入 (P008)"),
            ("P008", "秦岭主站自动气象站", "气象地点", "grid", "weather", None, None, -74.9365, 163.7150, 0, 0, 0, 1, "NWP + 本地微气象融合", "本地采集 + Open-Meteo"),
            ("P009", "恩克斯堡北坡测风塔", "气象地点", "unit", "weather", None, None, -74.9310, 163.7225, 0, 0, 0, 1, "NWP + 本地微气象融合", "本地采集 + NOAA NWP"),
        ]
        default_bindings: dict[str, tuple[list[str], str]] = {
            "P001": ([f"ACWindGen:{i}" for i in range(1, 12)] + ["ACPVGen:1", "DCPVGen:1", "DCPVGen:2", "DCPVGen:3", "ACLoad:1", "DCLoad:1"], "samp_renewgen_p001"),
            "P002": ([f"ACWindGen:{i}" for i in range(1, 12)], "samp_renewgen_p002"),
            "P003": (["ACLoad:1", "ACLoad:2", "DCLoad:1", "HydroLoad:1"], "samp_load_p003"),
            "P004": (["ACWindGen:1"], "samp_renewgen_p004"),
            "P005": (["ACPVGen:1", "DCPVGen:1", "DCPVGen:2", "DCPVGen:3"], "samp_renewgen_p005"),
            "P006": (["ACLoad:1", "DCLoad:1"], "samp_load_p006"),
            "P007": (["ACLoad:2", "HydroLoad:1"], "samp_load_p007"),
            "P008": ([], "samp_weather_p008"),
            "P009": ([], "samp_weather_p009"),
        }
        def _do_seed(conn: sqlite3.Connection) -> None:
            for row in points:
                pid, name, ptype, scope_level, domain, parent_pid, weather_pid, lat, lon, pv, wind, load_cap, enabled, model_name, weather_src = row
                objs = self._objects_for_point(ptype, pv, wind, domain)
                def_devs, def_samp = default_bindings.get(pid, ([], f"samp_{domain}_{pid.lower()}"))
                conn.execute(
                    """INSERT INTO forecast_points
                    (point_id,name,point_type,scope_level,domain,parent_point_id,weather_point_id,latitude,longitude,pv_capacity_kw,wind_capacity_kw,load_capacity_kw,objects_json,device_ids_json,samp_point_id,enabled,model_name,weather_source,created_at,updated_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    ON CONFLICT(point_id) DO NOTHING""",
                    (pid, name, ptype, scope_level, domain, parent_pid, weather_pid, lat, lon, pv, wind, load_cap, json.dumps(objs, ensure_ascii=False), json.dumps(def_devs, ensure_ascii=False), def_samp, enabled, model_name, weather_src, now, now),
                )
                # 对已有老库记录中尚未绑定默认设备或 SAMP 点位的行做温和补齐
                conn.execute(
                    """UPDATE forecast_points
                       SET device_ids_json = CASE WHEN COALESCE(TRIM(device_ids_json), '') IN ('', '[]') THEN ? ELSE device_ids_json END,
                           samp_point_id = CASE WHEN COALESCE(TRIM(samp_point_id), '') = '' THEN ? ELSE samp_point_id END
                       WHERE point_id = ?""",
                    (json.dumps(def_devs, ensure_ascii=False), def_samp, pid),
                )
            nwp = [
                ("openmeteo-icon", "Open-Meteo", "open-meteo.com", "ICON / IFS (15min · 历史+预测)", "https://api.open-meteo.com/v1/forecast", 15, ["wind_speed_10m", "temperature_2m", "shortwave_radiation"]),
                ("visual-crossing", "Visual Crossing", "visualcrossing.com", "Timeline (历史+预测统一)", "https://weather.visualcrossing.com/VisualCrossingWebServices/rest/services/timeline", 60, ["windspeed", "temp", "solarradiation"]),
                ("solcast-solar", "Solcast", "solcast.com", "GHI / 气象 (15min · 历史+预测)", "https://api.solcast.com.au/data/forecast/radiation_and_weather", 30, ["wind_speed_10m", "air_temp", "ghi"]),
                ("meteoblue-nems", "Meteoblue", "meteoblue.com", "NEMS 多模式 (15min · 历史+预测)", "https://my.meteoblue.com/packages/basic-15min_solar-15min", 15, ["windspeed", "temperature", "ghi_instant"]),
                ("noaa-gfs", "NOAA GFS", "NOAA", "GFS (备用)", None, 60, ["wind_speed_10m", "temperature_2m", "shortwave_radiation"]),
            ]
            for source_id, name, provider, model, endpoint, refresh, variables in nwp:
                conn.execute(
                    """INSERT INTO weather_db.nwp_sources(source_id,name,provider,model_name,endpoint,refresh_minutes,variables_json,enabled,status,updated_at)
                    VALUES(?,?,?,?,?,?,?,1,'configured',?)
                    ON CONFLICT(source_id) DO NOTHING""",
                    (source_id, name, provider, model, endpoint, refresh, json.dumps(variables, ensure_ascii=False), now),
                )
            objects = [
                ("OBJ-GRID", "P001", "秦岭站全网新能源汇总", "grid", "mixed", None, 200.0),
                ("OBJ-WIND-P002", "P002", "恩克斯堡北坡风机群", "group", "wind", "OBJ-GRID", 420.0),
                ("OBJ-WIND-P002-U01", "P002", "北坡风机 WT-001 (兼容对象)", "unit", "wind", "OBJ-WIND-P002", 420.0),
                ("OBJ-PV-P001-U01", "P001", "站区光伏 PV-001 (兼容对象)", "unit", "pv", "OBJ-GRID", 120.0),
                ("OBJ-LOAD-P003", "P003", "秦岭站全网总负荷", "grid", "load", None, 260.0),
                ("OBJ-UNIT-P004", "P004", "北坡 1# 风机 WT-001", "unit", "wind", "OBJ-WIND-P002", 140.0),
                ("OBJ-UNIT-P005", "P005", "站区光伏阵列 PV-001", "unit", "pv", "OBJ-GRID", 120.0),
                ("OBJ-GROUP-P006", "P006", "科研与生活区负荷组", "group", "load", "OBJ-LOAD-P003", 150.0),
                ("OBJ-UNIT-P007", "P007", "供暖与制淡主机负荷", "unit", "load", "OBJ-GROUP-P006", 65.0),
                ("OBJ-WEATHER-P008", "P008", "秦岭主站自动气象站", "grid", "weather", None, 0.0),
                ("OBJ-WEATHER-P009", "P009", "恩克斯堡北坡测风塔", "unit", "weather", None, 0.0),
            ]
            for object_id, point_id, name, object_type, technology, parent_id, capacity in objects:
                conn.execute(
                    """INSERT INTO forecast_objects
                    (object_id,point_id,object_name,object_type,technology,parent_object_id,capacity_kw,enabled,metadata_json,created_at,updated_at)
                    VALUES(?,?,?,?,?,?,?,1,'{}',?,?)
                    ON CONFLICT(object_id) DO UPDATE SET point_id=excluded.point_id,object_name=excluded.object_name,
                    object_type=excluded.object_type,technology=excluded.technology,parent_object_id=excluded.parent_object_id,
                    capacity_kw=excluded.capacity_kw,updated_at=excluded.updated_at""",
                    (object_id, point_id, name, object_type, technology, parent_id, capacity, now, now),
                )
            default_schedules = [
                ("SCH-WEATHER-WEEK-AHEAD", "默认周前气象预测", json.dumps(["P008", "P009"]), json.dumps(["OBJ-WEATHER-P008", "OBJ-WEATHER-P009"]), "weather", "week_ahead", 10080),
                ("SCH-WEATHER-DAY-AHEAD", "默认日前气象预测", json.dumps(["P008", "P009"]), json.dumps(["OBJ-WEATHER-P008", "OBJ-WEATHER-P009"]), "weather", "day_ahead", 1440),
                ("SCH-WEATHER-ULTRASHORT", "默认日内气象超短期", json.dumps(["P008", "P009"]), json.dumps(["OBJ-WEATHER-P008", "OBJ-WEATHER-P009"]), "weather", "ultrashort", 15),
                ("SCH-DEFAULT-WEEK-AHEAD", "默认周前调度预测", json.dumps(["P001", "P002", "P003"]), json.dumps(["OBJ-GRID", "OBJ-WIND-P002", "OBJ-LOAD-P003"]), "combined", "week_ahead", 10080),
                ("SCH-DEFAULT-DAY-AHEAD", "默认日前调度预测", json.dumps(["P001", "P002", "P003"]), json.dumps(["OBJ-GRID", "OBJ-WIND-P002", "OBJ-LOAD-P003"]), "combined", "day_ahead", 1440),
                ("SCH-DEFAULT-ULTRASHORT", "默认日内超短期预测", json.dumps(["P001", "P002", "P003"]), json.dumps(["OBJ-GRID", "OBJ-WIND-P002", "OBJ-LOAD-P003"]), "combined", "ultrashort", 15),
            ]
            for sch_id, sch_name, p_json, o_json, f_kind, h_name, cadence in default_schedules:
                conn.execute(
                    """INSERT INTO forecast_schedules
                    (schedule_id,name,point_ids_json,object_ids_json,forecast_kind,horizon,enabled,cadence_minutes,next_run_at,updated_at)
                    VALUES(?,?,?,?,?,?,1,?,?,?)
                    ON CONFLICT(schedule_id) DO NOTHING""",
                    (sch_id, sch_name, p_json, o_json, f_kind, h_name, cadence, now, now),
                )
            # 平滑迁移旧版默认综合计划：剥离纯气象点位 P008/P009，改由 SCH-WEATHER-* 独立按 weather 域调度
            for legacy_id in ("SCH-DEFAULT-WEEK-AHEAD", "SCH-DEFAULT-DAY-AHEAD", "SCH-DEFAULT-ULTRASHORT"):
                row_s = conn.execute(
                    "SELECT point_ids_json, object_ids_json FROM forecast_schedules WHERE schedule_id=?",
                    (legacy_id,),
                ).fetchone()
                if row_s:
                    try:
                        pids = [p for p in json.loads(row_s["point_ids_json"] or "[]") if p not in ("P008", "P009")]
                        oids = [o for o in json.loads(row_s["object_ids_json"] or "[]") if o not in ("OBJ-WEATHER-P008", "OBJ-WEATHER-P009")]
                        if pids and len(pids) != len(json.loads(row_s["point_ids_json"] or "[]")):
                            conn.execute(
                                "UPDATE forecast_schedules SET point_ids_json=?, object_ids_json=?, updated_at=? WHERE schedule_id=?",
                                (json.dumps(pids), json.dumps(oids), now, legacy_id),
                            )
                    except Exception:
                        pass
            for point_id in ("P001", "P002", "P003", "P004", "P005", "P006", "P007", "P008", "P009"):
                for horizon, schedule_time in (("hour_ahead", "每小时"), ("ultrashort", "每15分钟"), ("day_ahead", "06:00"), ("week_ahead", "06:30")):
                    conn.execute(
                        """INSERT INTO forecast_tasks(task_id,point_id,forecast_kind,horizon,enabled,schedule_time,timezone,updated_at)
                        VALUES(?,?,?,?,1,?,?,?) ON CONFLICT(task_id) DO NOTHING""",
                        (f"TASK-{point_id}-{horizon}", point_id, "weather" if point_id in ("P008", "P009") else "combined", horizon, schedule_time, "Antarctica/McMurdo", now),
                    )

        self._run_write(_do_seed)

    def upsert_point(self, point: Mapping[str, object]) -> None:
        now = utc_now()
        pid = str(point["id"])
        ptype = str(point.get("type", "custom"))
        scope_level = str(point.get("scope_level") or self._infer_scope_level(ptype))
        if scope_level not in {"grid", "group", "unit"}:
            scope_level = "grid"
        pv_val = float(point.get("pv", 0) or 0)
        wind_val = float(point.get("wind", 0) or 0)
        load_val = float(point.get("load_capacity_kw", point.get("load_cap", 0)) or 0)
        domain = str(point.get("domain") or self._infer_domain(ptype, pv_val, wind_val, point.get("objects")))
        if domain not in {"weather", "renewable", "load", "mixed"}:
            domain = "mixed"
        parent_pid = str(point["parent_point_id"]).strip() if point.get("parent_point_id") else None
        weather_pid = str(point["weather_point_id"]).strip() if point.get("weather_point_id") else None
        if domain == "weather":
            weather_pid = None
        objects = point.get("objects")
        if not objects:
            objects = self._objects_for_point(ptype, pv_val, wind_val, domain)
        raw_devices = point.get("device_ids")
        enabled_int = int(bool(point.get("enabled", True)))

        def _do_upsert(conn: sqlite3.Connection) -> None:
            if raw_devices is None:
                # 未显式传入 device_ids 时保留库中已有绑定
                old_row = conn.execute("SELECT device_ids_json, samp_point_id FROM forecast_points WHERE point_id=?", (pid,)).fetchone()
                device_ids_eff = json.loads(old_row["device_ids_json"] or "[]") if old_row and old_row["device_ids_json"] else []
                existing_samp_eff = str(old_row["samp_point_id"] or "") if old_row else ""
            else:
                device_ids_eff = [str(d).strip() for d in (raw_devices if isinstance(raw_devices, list) else []) if str(d).strip()]
                existing_samp_eff = ""
            if "samp_point_id" in point:
                samp_point_id_eff = str(point.get("samp_point_id") or "").strip()
            else:
                if raw_devices is not None:
                    old_row = conn.execute("SELECT samp_point_id FROM forecast_points WHERE point_id=?", (pid,)).fetchone()
                    existing_samp_eff = str(old_row["samp_point_id"] or "") if old_row else ""
                samp_point_id_eff = existing_samp_eff
            conn.execute(
                """INSERT INTO forecast_points
                (point_id,name,point_type,scope_level,domain,parent_point_id,weather_point_id,latitude,longitude,pv_capacity_kw,wind_capacity_kw,load_capacity_kw,objects_json,device_ids_json,samp_point_id,enabled,model_name,weather_source,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(point_id) DO UPDATE SET name=excluded.name, point_type=excluded.point_type,
                scope_level=excluded.scope_level, domain=excluded.domain, parent_point_id=excluded.parent_point_id,
                weather_point_id=excluded.weather_point_id,
                latitude=excluded.latitude, longitude=excluded.longitude, pv_capacity_kw=excluded.pv_capacity_kw,
                wind_capacity_kw=excluded.wind_capacity_kw, load_capacity_kw=excluded.load_capacity_kw,
                objects_json=excluded.objects_json, device_ids_json=excluded.device_ids_json,
                samp_point_id=excluded.samp_point_id, enabled=excluded.enabled, model_name=excluded.model_name,
                weather_source=excluded.weather_source, updated_at=excluded.updated_at""",
                (
                    pid, point["name"], ptype, scope_level, domain, parent_pid, weather_pid,
                    point.get("lat"), point.get("lon"), pv_val, wind_val, load_val,
                    json.dumps(objects, ensure_ascii=False), json.dumps(device_ids_eff, ensure_ascii=False), samp_point_id_eff,
                    enabled_int,
                    point.get("model", "Ridge 15分钟基线"), point.get("source", "本地采集 + Open-Meteo"), now, now,
                ),
            )
            existing_obj = conn.execute("SELECT object_id FROM forecast_objects WHERE point_id=? LIMIT 1", (pid,)).fetchone()
            tech = "weather" if domain == "weather" else "load" if domain == "load" else ("pv" if pv_val > 0 and wind_val <= 0 else "wind" if wind_val > 0 and pv_val <= 0 else "mixed")
            cap = load_val if domain == "load" else (pv_val + wind_val)
            obj_id = existing_obj["object_id"] if existing_obj else f"OBJ-{pid}"
            conn.execute(
                """INSERT INTO forecast_objects
                (object_id,point_id,object_name,object_type,technology,parent_object_id,capacity_kw,enabled,metadata_json,created_at,updated_at)
                VALUES(?,?,?,?,?,NULL,?,?,'{}',?,?)
                ON CONFLICT(object_id) DO UPDATE SET object_name=excluded.object_name, object_type=excluded.object_type,
                technology=excluded.technology, capacity_kw=excluded.capacity_kw, enabled=excluded.enabled, updated_at=excluded.updated_at""",
                (obj_id, pid, point["name"], scope_level, tech, cap, enabled_int, now, now),
            )

        self._run_write(_do_upsert)

    def list_points(self, domain: str | None = None, scope_level: str | None = None) -> list[dict[str, object]]:
        clauses: list[str] = []
        params: list[object] = []
        if domain and domain != "all":
            if domain == "weather":
                clauses.append("(p.domain='weather' OR p.domain='mixed')")
            elif domain == "renewable":
                clauses.append("(p.domain='renewable' OR p.domain='mixed' OR p.pv_capacity_kw>0 OR p.wind_capacity_kw>0)")
            elif domain == "load":
                clauses.append("(p.domain='load' OR p.domain='mixed' OR p.objects_json LIKE '%\"load\"%')")
            else:
                clauses.append("p.domain=?"); params.append(domain)
        if scope_level and scope_level != "all":
            clauses.append("p.scope_level=?"); params.append(scope_level)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(
                f"""SELECT p.*,
                    (SELECT MAX(started_at) FROM forecast_runs r WHERE r.point_id=p.point_id) AS last_run_at,
                    (SELECT COUNT(*) FROM forecast_runs r WHERE r.point_id=p.point_id) AS run_count,
                    (SELECT COUNT(*) FROM model_registry m WHERE m.point_id=p.point_id AND m.status='active') AS active_model_count,
                    (SELECT e.mae FROM forecast_evaluations e WHERE e.point_id=p.point_id AND e.status='success' ORDER BY e.evaluated_at DESC LIMIT 1) AS latest_mae,
                    (SELECT AVG(CASE WHEN quality_code='valid' THEN 1.0 ELSE 0.0 END)
                       FROM weather_db.weather_observations w WHERE w.point_id=p.point_id) AS weather_quality,
                    (SELECT AVG(CASE WHEN quality_code='valid' THEN 1.0 ELSE 0.0 END)
                       FROM energy_measurements e WHERE e.point_id=p.point_id) AS energy_quality
                   FROM forecast_points p{where} ORDER BY p.point_id""",
                params,
            ).fetchall()
        result = []
        for row in rows:
            quality_values = [value for value in (row["weather_quality"], row["energy_quality"]) if value is not None]
            quality = f"{sum(quality_values) / len(quality_values) * 100:.1f}%" if quality_values else "待检查"
            row_keys = row.keys()
            scope = row["scope_level"] if "scope_level" in row_keys and row["scope_level"] else self._infer_scope_level(row["point_type"])
            dom = row["domain"] if "domain" in row_keys and row["domain"] else self._infer_domain(row["point_type"], row["pv_capacity_kw"], row["wind_capacity_kw"], json.loads(row["objects_json"] or "[]"))
            result.append(
                {
                    "id": row["point_id"], "name": row["name"], "type": row["point_type"],
                    "scope_level": scope, "domain": dom,
                    "parent_point_id": row["parent_point_id"] if "parent_point_id" in row_keys else None,
                    "weather_point_id": row["weather_point_id"] if "weather_point_id" in row_keys else None,
                    "lat": row["latitude"], "lon": row["longitude"], "pv": row["pv_capacity_kw"],
                    "wind": row["wind_capacity_kw"],
                    "load_capacity_kw": row["load_capacity_kw"] if "load_capacity_kw" in row_keys else 0.0,
                    "objects": json.loads(row["objects_json"] or "[]"),
                    "device_ids": json.loads(row["device_ids_json"] or "[]") if "device_ids_json" in row_keys else [],
                    "samp_point_id": str(row["samp_point_id"] or "") if "samp_point_id" in row_keys else "",
                    "enabled": bool(row["enabled"]), "model": row["model_name"], "source": row["weather_source"],
                    "quality": quality, "lastRun": row["last_run_at"] or "未运行",
                    "run_count": int(row["run_count"] or 0),
                    "active_model_count": int(row["active_model_count"] or 0),
                    "latest_mae": row["latest_mae"],
                }
            )
        return result

    @staticmethod
    def _infer_scope_level(point_type: object) -> str:
        text = str(point_type or "").lower()
        if any(k in text for k in ("单机", "unit", "风机 ", "逆变器", "主机")):
            return "unit"
        if any(k in text for k in ("组合", "group", "场", "群", "plant", "组")):
            return "group"
        return "grid"

    @staticmethod
    def _infer_domain(point_type: object, pv: object, wind: object, objects: object = None) -> str:
        text = str(point_type or "").lower()
        if "气象" in text or text == "weather":
            return "weather"
        if "综合" in text or "微网" in text or "储" in text:
            return "mixed"
        if "负荷" in text or text in {"load", "load_point"}:
            return "load"
        if float(pv or 0) > 0 or float(wind or 0) > 0:
            return "renewable"
        if isinstance(objects, list) and objects == ["load"]:
            return "load"
        return "mixed"

    @staticmethod
    def _objects_for_point(point_type: object, pv: object, wind: object, domain: str | None = None) -> list[str]:
        if domain == "weather":
            return ["weather"]
        if domain == "load":
            return ["load"]
        point_type = str(point_type or "").lower()
        if "负荷" in point_type or point_type in {"load", "load_point"}:
            return ["load"]
        objects = []
        if float(pv or 0) > 0:
            objects.append("pv")
        if float(wind or 0) > 0:
            objects.append("wind")
        if "综合" in point_type or "储" in point_type or "微网" in point_type:
            objects.append("load")
        return objects or ["load"]

    def list_objects(self, object_id: str | None = None, enabled_only: bool = False) -> list[dict[str, object]]:
        clauses = []
        params: list[object] = []
        if object_id:
            clauses.append("o.object_id=?")
            params.append(object_id)
        if enabled_only:
            clauses.append("o.enabled=1")
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(
                f"""SELECT o.*,p.name AS point_name,p.point_type,p.latitude,p.longitude
                    FROM forecast_objects o JOIN forecast_points p ON p.point_id=o.point_id{where}
                    ORDER BY o.object_type,o.object_id""",
                params,
            ).fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["enabled"] = bool(item["enabled"])
            item["metadata"] = json.loads(item.pop("metadata_json") or "{}")
            result.append(item)
        return result

    def upsert_object(self, obj: Mapping[str, object]) -> None:
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> None:
            conn.execute(
                """INSERT INTO forecast_objects
                (object_id,point_id,object_name,object_type,technology,parent_object_id,capacity_kw,enabled,metadata_json,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(object_id) DO UPDATE SET point_id=excluded.point_id,object_name=excluded.object_name,
                object_type=excluded.object_type,technology=excluded.technology,parent_object_id=excluded.parent_object_id,
                capacity_kw=excluded.capacity_kw,enabled=excluded.enabled,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at""",
                (
                    obj["object_id"], obj["point_id"], obj.get("object_name", obj["object_id"]),
                    obj.get("object_type", "point"), obj.get("technology", "mixed"), obj.get("parent_object_id"),
                    float(obj.get("capacity_kw", 0) or 0), int(bool(obj.get("enabled", True))),
                    json.dumps(obj.get("metadata", {}), ensure_ascii=False), obj.get("created_at", now), now,
                ),
            )

        self._run_write(_do)

    def resolve_object(self, object_id: str | None) -> dict[str, object] | None:
        if not object_id:
            return None
        objects = self.list_objects(object_id)
        return objects[0] if objects else None

    def create_run(
        self,
        run_id: str,
        point_id: str | None,
        kind: str,
        horizon: str,
        trigger: str = "manual",
        scheduled_at: str | None = None,
        object_id: str | None = None,
        model_id: str | None = None,
        model_name: str | None = None,
    ) -> None:
        started_at = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                "INSERT INTO forecast_runs(run_id,point_id,object_id,forecast_kind,horizon,trigger_type,model_id,model_name,scheduled_at,started_at,status) VALUES(?,?,?,?,?,?,?,?,?,?,'accepted')",
                (run_id, point_id, object_id or point_id, kind, horizon, trigger, model_id, model_name, scheduled_at, started_at),
            )
        )

    def update_run_model(self, run_id: str, model_id: str | None, model_name: str | None) -> None:
        """记录本次预测运行实际加载的模型编号与名称。"""
        self._run_write(
            lambda conn: conn.execute(
                "UPDATE forecast_runs SET model_id=?, model_name=? WHERE run_id=?",
                (model_id, model_name, run_id),
            )
        )

    def finish_run(self, run_id: str, status: str, rows_written: int = 0, error_message: str | None = None) -> None:
        finished_at = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                "UPDATE forecast_runs SET status=?, finished_at=?, rows_written=?, error_message=? WHERE run_id=?",
                (status, finished_at, rows_written, error_message, run_id),
            )
        )

    def delete_point(self, point_id: str) -> bool:
        """同步删除三大分库中指定预测点及其全部关联子表记录。"""
        def _do(conn: sqlite3.Connection) -> bool:
            exists = conn.execute("SELECT 1 FROM forecast_points WHERE point_id=?", (point_id,)).fetchone()
            if not exists:
                return False
            conn.execute("UPDATE forecast_objects SET parent_object_id=NULL WHERE parent_object_id IN (SELECT object_id FROM forecast_objects WHERE point_id=?)", (point_id,))
            for table in (
                "weather_db.weather_forecasts",
                "weather_db.nwp_forecasts",
                "weather_db.weather_observations",
                "load_db.load_forecasts",
                "load_db.load_measurements",
                "forecast_evaluations",
                "renewgen_forecasts",
                "renewgen_measurements",
                "curtailment_events",
                "model_updates",
                "training_runs",
                "model_registry",
                "forecast_tasks",
                "forecast_runs",
                "forecast_objects",
            ):
                conn.execute(f"DELETE FROM {table} WHERE point_id=?", (point_id,))
            conn.execute("DELETE FROM forecast_points WHERE point_id=?", (point_id,))
            return True

        return bool(self._run_write(_do))

    def delete_object(self, object_id: str) -> bool:
        """删除指定预测对象，并解除父子引用关系。"""
        def _do(conn: sqlite3.Connection) -> bool:
            exists = conn.execute("SELECT 1 FROM forecast_objects WHERE object_id=?", (object_id,)).fetchone()
            if not exists:
                return False
            conn.execute("UPDATE forecast_objects SET parent_object_id=NULL WHERE parent_object_id=?", (object_id,))
            for table in ("model_updates", "training_runs", "model_registry"):
                conn.execute(f"UPDATE {table} SET object_id=NULL WHERE object_id=?", (object_id,))
            conn.execute("DELETE FROM forecast_objects WHERE object_id=?", (object_id,))
            return True

        return bool(self._run_write(_do))

    def delete_schedule(self, schedule_id: str) -> bool:
        """删除指定自动定时调度任务。"""
        return bool(
            self._run_write(
                lambda conn: conn.execute("DELETE FROM forecast_schedules WHERE schedule_id=?", (schedule_id,)).rowcount > 0
            )
        )

    def list_runs(
        self,
        limit: int = 50,
        status: str | None = None,
        point_id: str | None = None,
        horizon: str | None = None,
        object_id: str | None = None,
        horizons: Sequence[str] | None = None,
        kind: str | None = None,
    ) -> list[dict[str, object]]:
        with self.connection() as conn:
            clauses = []
            params: list[object] = []
            if status:
                clauses.append("status=?"); params.append(status)
            if point_id:
                clauses.append("point_id=?"); params.append(point_id)
            if horizons:
                placeholders = ",".join("?" for _ in horizons)
                clauses.append(f"horizon IN ({placeholders})"); params.extend(horizons)
            elif horizon:
                clauses.append("horizon=?"); params.append(horizon)
            if object_id:
                clauses.append("object_id=?"); params.append(object_id)
            if kind:
                clauses.append("(forecast_kind=? OR forecast_kind='combined')"); params.append(kind)
            where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = conn.execute(f"SELECT * FROM forecast_runs{where} ORDER BY started_at DESC LIMIT ?", (*params, min(max(int(limit), 1), 200))).fetchall()
        return [dict(r) for r in rows]

    @staticmethod
    def _decode_model_row(row: sqlite3.Row) -> dict[str, object]:
        item = dict(row)
        item["hyperparams"] = json.loads(item.pop("hyperparams_json") or "{}")
        item["metrics"] = json.loads(item.pop("metrics_json") or "{}")
        item["strategy"] = str(item.get("model_type") or item["hyperparams"].get("strategy") or "hybrid_ridge")
        item["is_active"] = item.get("status") == "active"
        apath = str(item.get("artifact_path") or "").strip()
        item["artifact_exists"] = bool(apath and Path(apath).is_file())
        item["artifact_file"] = Path(apath).name if apath else ""
        return item

    def register_model(self, model: Mapping[str, object]) -> None:
        now = utc_now()
        status = str(model.get("status", "active"))
        point_id = model.get("point_id")
        target_kind = str(model.get("target_kind", "combined"))
        domain = str(model.get("domain") or "").strip()
        horizon = str(model.get("horizon", "day_ahead"))
        model_id = str(model["model_id"])
        def _do_reg(conn: sqlite3.Connection) -> None:
            # 同一点位/业务域/周期下仅保留一个唯一 active 生效模型，旧版本自动归档为 retired
            if status == "active":
                if domain:
                    conn.execute(
                        """UPDATE model_registry SET status='retired', updated_at=?
                           WHERE model_id != ? AND status='active'
                             AND COALESCE(point_id, '') = COALESCE(?, '')
                             AND target_kind = ? AND horizon = ?
                             AND COALESCE(domain, '') = ?""",
                        (now, model_id, point_id, target_kind, horizon, domain),
                    )
                else:
                    conn.execute(
                        """UPDATE model_registry SET status='retired', updated_at=?
                           WHERE model_id != ? AND status='active'
                             AND COALESCE(point_id, '') = COALESCE(?, '')
                             AND target_kind = ? AND horizon = ?
                             AND COALESCE(domain, '') = ''""",
                        (now, model_id, point_id, target_kind, horizon),
                    )
            conn.execute(
                """INSERT INTO model_registry
                (model_id,model_name,model_type,target_kind,domain,horizon,point_id,object_id,version,status,artifact_path,hyperparams_json,metrics_json,trained_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(model_id) DO UPDATE SET model_name=excluded.model_name,model_type=excluded.model_type,
                target_kind=excluded.target_kind,domain=excluded.domain,horizon=excluded.horizon,point_id=excluded.point_id,object_id=excluded.object_id,version=excluded.version,
                status=excluded.status,artifact_path=excluded.artifact_path,hyperparams_json=excluded.hyperparams_json,
                metrics_json=excluded.metrics_json,updated_at=excluded.updated_at""",
                (model_id, model.get("model_name", "混合特征 Ridge 15分钟"), model.get("model_type", "ridge"),
                 target_kind, domain, horizon, point_id, model.get("object_id"),
                 model.get("version", "v1"), status, model.get("artifact_path"),
                 json.dumps(model.get("hyperparams", {}), ensure_ascii=False), json.dumps(model.get("metrics", {}), ensure_ascii=False),
                 model.get("trained_at", now), now),
            )

        self._run_write(_do_reg)

    def get_model(self, model_id: str) -> dict[str, object] | None:
        """按 model_id 精确查询单条模型注册记录。"""
        with self.connection() as conn:
            row = conn.execute("SELECT * FROM model_registry WHERE model_id=?", (model_id,)).fetchone()
        return self._decode_model_row(row) if row is not None else None

    def get_active_model(
        self,
        point_id: str | None,
        target_kind: str,
        horizon: str,
        object_id: str | None = None,
        domain: str | None = None,
    ) -> dict[str, object] | None:
        """查询指定点位、业务域与周期的当前生效（active）模型，优先精确匹配点位与专业域。"""
        dom = str(domain or "").strip()
        with self.connection() as conn:
            if dom:
                rows = conn.execute(
                    """SELECT * FROM model_registry
                       WHERE status='active' AND horizon=?
                         AND (target_kind=? OR target_kind='combined')
                         AND (point_id=? OR point_id IS NULL)
                         AND (COALESCE(domain, '')=? OR COALESCE(domain, '')='')
                       ORDER BY
                         CASE WHEN point_id=? THEN 0 ELSE 1 END,
                         CASE WHEN COALESCE(domain, '')=? THEN 0 ELSE 1 END,
                         CASE WHEN ? IS NOT NULL AND object_id=? THEN 0 ELSE 1 END,
                         CASE WHEN target_kind=? THEN 0 ELSE 1 END,
                         updated_at DESC
                       LIMIT 5""",
                    (horizon, target_kind, point_id, dom, point_id, dom, object_id, object_id, target_kind),
                ).fetchall()
            else:
                rows = conn.execute(
                    """SELECT * FROM model_registry
                       WHERE status='active' AND horizon=?
                         AND (target_kind=? OR target_kind='combined')
                         AND (point_id=? OR point_id IS NULL)
                       ORDER BY
                         CASE WHEN point_id=? THEN 0 ELSE 1 END,
                         CASE WHEN ? IS NOT NULL AND object_id=? THEN 0 ELSE 1 END,
                         CASE WHEN target_kind=? THEN 0 ELSE 1 END,
                         updated_at DESC
                       LIMIT 5""",
                    (horizon, target_kind, point_id, point_id, object_id, object_id, target_kind),
                ).fetchall()
        decoded = [self._decode_model_row(r) for r in rows]
        for item in decoded:
            if item.get("artifact_exists"):
                return item
        return decoded[0] if decoded else None

    def activate_model(self, model_id: str) -> dict[str, object]:
        """将指定模型设为当前同组（point_id/target_kind/domain/horizon）的唯一生效模型。"""
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> dict[str, object]:
            row = conn.execute("SELECT * FROM model_registry WHERE model_id=?", (model_id,)).fetchone()
            if row is None:
                raise ValueError(f"unknown model_id: {model_id}")
            row_domain = str(row["domain"] or "") if "domain" in row.keys() else ""
            conn.execute(
                """UPDATE model_registry SET status='retired', updated_at=?
                   WHERE model_id != ? AND status='active'
                     AND COALESCE(point_id, '') = COALESCE(?, '')
                     AND target_kind = ? AND horizon = ?
                     AND COALESCE(domain, '') = ?""",
                (now, model_id, row["point_id"], row["target_kind"], row["horizon"], row_domain),
            )
            conn.execute(
                "UPDATE model_registry SET status='active', updated_at=? WHERE model_id=?",
                (now, model_id),
            )
            updated = conn.execute("SELECT * FROM model_registry WHERE model_id=?", (model_id,)).fetchone()
            return self._decode_model_row(updated)

        return self._run_write(_do)

    def delete_model(self, model_id: str) -> dict[str, object] | None:
        """删除指定模型台账并解除历史关联引用（返回被删记录以便清理权重文件）。"""
        def _do(conn: sqlite3.Connection) -> dict[str, object] | None:
            row = conn.execute("SELECT * FROM model_registry WHERE model_id=?", (model_id,)).fetchone()
            if row is None:
                return None
            decoded = self._decode_model_row(row)
            conn.execute("UPDATE training_runs SET model_id=NULL WHERE model_id=?", (model_id,))
            conn.execute("DELETE FROM model_updates WHERE model_id=?", (model_id,))
            conn.execute("DELETE FROM model_registry WHERE model_id=?", (model_id,))
            return decoded

        return self._run_write(_do)

    def list_models(
        self,
        point_id: str | None = None,
        horizon: str | None = None,
        object_id: str | None = None,
        limit: int = 100,
        horizons: Sequence[str] | None = None,
        target_kind: str | None = None,
        domain: str | None = None,
    ) -> list[dict[str, object]]:
        limit = min(max(int(limit), 1), 500)
        clauses, params = [], []
        if point_id:
            clauses.append("point_id=?"); params.append(point_id)
        if horizons:
            placeholders = ",".join("?" for _ in horizons)
            clauses.append(f"horizon IN ({placeholders})"); params.extend(horizons)
        elif horizon:
            clauses.append("horizon=?"); params.append(horizon)
        if object_id:
            clauses.append("object_id=?"); params.append(object_id)
        if target_kind:
            clauses.append("(target_kind=? OR target_kind='combined')"); params.append(target_kind)
        dom = str(domain or "").strip()
        if dom and dom != "all":
            clauses.append("(COALESCE(domain, '')=? OR COALESCE(domain, '')='')"); params.append(dom)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(
                f"SELECT * FROM model_registry {where} ORDER BY CASE WHEN status='active' THEN 0 ELSE 1 END, updated_at DESC LIMIT ?",
                (*params, limit),
            ).fetchall()
        return [self._decode_model_row(row) for row in rows]

    def create_training_run(self, training_id: str, point_id: str | None, target_kind: str, horizon: str, mode: str, window_size: int | None = None, model_id: str | None = None, object_id: str | None = None, domain: str | None = None) -> None:
        started_at = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                "INSERT INTO training_runs(training_id,model_id,point_id,object_id,target_kind,domain,horizon,training_mode,window_size,started_at,status) VALUES(?,?,?,?,?,?,?,?,?,?, 'running')",
                (training_id, model_id, point_id, object_id, target_kind, str(domain or "").strip(), horizon, mode, window_size, started_at),
            )
        )

    def finish_training_run(self, training_id: str, status: str, model_id: str | None = None, sample_count: int = 0, metrics: Mapping[str, object] | None = None, error_message: str | None = None) -> None:
        finished_at = utc_now()
        metrics_str = json.dumps(metrics or {}, ensure_ascii=False)
        self._run_write(
            lambda conn: conn.execute(
                "UPDATE training_runs SET status=?,model_id=COALESCE(?,model_id),finished_at=?,sample_count=?,metrics_json=?,error_message=? WHERE training_id=?",
                (status, model_id, finished_at, sample_count, metrics_str, error_message, training_id),
            )
        )

    def list_training_runs(self, limit: int = 50) -> list[dict[str, object]]:
        with self.connection() as conn:
            rows = conn.execute("SELECT * FROM training_runs ORDER BY started_at DESC LIMIT ?", (min(max(int(limit), 1), 200),)).fetchall()
        result = []
        for row in rows:
            item = dict(row); item["metrics"] = json.loads(item.pop("metrics_json") or "{}"); result.append(item)
        return result

    def save_model_update(self, update: Mapping[str, object]) -> None:
        created_at = update.get("created_at", utc_now())
        details_str = json.dumps(update.get("details", {}), ensure_ascii=False)
        self._run_write(
            lambda conn: conn.execute(
                """INSERT INTO model_updates(update_id,model_id,point_id,object_id,horizon,update_strategy,window_size,sample_count,status,created_at,details_json)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (update["update_id"], update["model_id"], update.get("point_id"), update.get("object_id"), update["horizon"], update.get("update_strategy", "rolling_window"), update.get("window_size"), update.get("sample_count", 0), update.get("status", "success"), created_at, details_str),
            )
        )

    def list_model_updates(self, limit: int = 50) -> list[dict[str, object]]:
        with self.connection() as conn:
            rows = conn.execute("SELECT * FROM model_updates ORDER BY created_at DESC LIMIT ?", (min(max(int(limit), 1), 200),)).fetchall()
        result = []
        for row in rows:
            item = dict(row); item["details"] = json.loads(item.pop("details_json") or "{}"); result.append(item)
        return result

    def upsert_schedule(self, schedule: Mapping[str, object]) -> None:
        now = utc_now()
        point_ids = schedule.get("point_ids", [])
        self._run_write(
            lambda conn: conn.execute(
                """INSERT INTO forecast_schedules(schedule_id,name,point_ids_json,object_ids_json,forecast_kind,horizon,enabled,cadence_minutes,next_run_at,last_run_at,last_run_id,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(schedule_id) DO UPDATE SET name=excluded.name,point_ids_json=excluded.point_ids_json,
                object_ids_json=excluded.object_ids_json,
                forecast_kind=excluded.forecast_kind,horizon=excluded.horizon,enabled=excluded.enabled,cadence_minutes=excluded.cadence_minutes,
                next_run_at=excluded.next_run_at,updated_at=excluded.updated_at""",
                (schedule["schedule_id"], schedule.get("name", "预测定时任务"), json.dumps(point_ids, ensure_ascii=False), json.dumps(schedule.get("object_ids", []), ensure_ascii=False), schedule.get("forecast_kind", "combined"), schedule.get("horizon", "day_ahead"), int(bool(schedule.get("enabled", True))), int(schedule.get("cadence_minutes", 1440)), schedule.get("next_run_at"), schedule.get("last_run_at"), schedule.get("last_run_id"), now),
            )
        )

    def list_schedules(self) -> list[dict[str, object]]:
        with self.connection() as conn:
            rows = conn.execute("SELECT * FROM forecast_schedules ORDER BY name").fetchall()
        result = []
        for row in rows:
            item = dict(row); item["point_ids"] = json.loads(item.pop("point_ids_json") or "[]"); item["object_ids"] = json.loads(item.pop("object_ids_json", "[]") or "[]"); item["enabled"] = bool(item["enabled"]); result.append(item)
        return result

    def list_nwp_sources(self) -> list[dict[str, object]]:
        with self.connection() as conn:
            rows = conn.execute("SELECT * FROM weather_db.nwp_sources ORDER BY source_id").fetchall()
        result = []
        for row in rows:
            item = dict(row)
            item["variables"] = json.loads(item.pop("variables_json") or "[]")
            item["enabled"] = bool(item["enabled"])
            result.append(item)
        return result

    def upsert_nwp_source(self, source: Mapping[str, object]) -> None:
        now = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                """INSERT INTO weather_db.nwp_sources(source_id,name,provider,model_name,endpoint,refresh_minutes,variables_json,enabled,status,last_sync_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,provider=excluded.provider,model_name=excluded.model_name,
                endpoint=excluded.endpoint,refresh_minutes=excluded.refresh_minutes,variables_json=excluded.variables_json,
                enabled=excluded.enabled,status=excluded.status,last_sync_at=excluded.last_sync_at,updated_at=excluded.updated_at""",
                (source["source_id"], source.get("name", source["source_id"]), source.get("provider", "custom"), source.get("model_name", "custom"), source.get("endpoint"), int(source.get("refresh_minutes", 60)), json.dumps(source.get("variables", []), ensure_ascii=False), int(bool(source.get("enabled", True))), source.get("status", "configured"), source.get("last_sync_at"), now),
            )
        )

    def save_nwp_forecasts(self, rows: Iterable[Mapping[str, object]]) -> int:
        row_list = list(rows)
        if not row_list:
            return 0
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> int:
            count = 0
            for row in row_list:
                conn.execute(
                    """INSERT OR REPLACE INTO weather_db.nwp_forecasts
                    (source_id,point_id,issued_at_utc,target_time_utc,horizon,wind_speed_mps,temperature_c,solar_radiation_wm2,quality_score,received_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?)""",
                    (
                        row["source_id"], row["point_id"], row["issued_at_utc"], row["target_time_utc"],
                        row.get("horizon", "day_ahead"), row.get("wind_speed_mps"), row.get("temperature_c"),
                        row.get("solar_radiation_wm2"), row.get("quality_score", 0.9), row.get("received_at", now),
                    ),
                )
                count += 1
            return count

        return int(self._run_write(_do))

    def list_nwp_forecasts(self, point_id: str | None = None, horizon: str | None = None, limit: int | str = 672) -> list[dict[str, object]]:
        limit = min(max(int(limit), 1), 5000)
        clauses = []
        params: list[object] = []
        if point_id:
            clauses.append("point_id=?"); params.append(point_id)
        if horizon:
            clauses.append("horizon=?"); params.append(horizon)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(f"SELECT * FROM weather_db.nwp_forecasts{where} ORDER BY target_time_utc LIMIT ?", (*params, limit)).fetchall()
        return [dict(row) for row in rows]

    def list_tasks(self, point_id: str | None = None) -> list[dict[str, object]]:
        with self.connection() as conn:
            if point_id:
                rows = conn.execute("SELECT * FROM forecast_tasks WHERE point_id=? ORDER BY task_id", (point_id,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM forecast_tasks ORDER BY task_id").fetchall()
        return [dict(row) | {"enabled": bool(row["enabled"])} for row in rows]

    def get_settings(self) -> dict[str, object]:
        with self.connection() as conn:
            rows = conn.execute("SELECT key,value FROM schema_meta WHERE key LIKE 'setting.%'").fetchall()
        result = {}
        for row in rows:
            try:
                result[row["key"][8:]] = json.loads(row["value"])
            except json.JSONDecodeError:
                result[row["key"][8:]] = row["value"]
        return result

    def save_settings(self, settings: Mapping[str, object]) -> None:
        items = [(f"setting.{key}", json.dumps(value, ensure_ascii=False)) for key, value in settings.items()]
        if not items:
            return
        self._run_write(
            lambda conn: conn.executemany(
                "INSERT INTO schema_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                items,
            )
        )

    def upsert_task(self, task: Mapping[str, object]) -> None:
        now = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                """INSERT INTO forecast_tasks(task_id,point_id,forecast_kind,horizon,enabled,schedule_time,timezone,updated_at)
                VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(task_id) DO UPDATE SET point_id=excluded.point_id,forecast_kind=excluded.forecast_kind,
                horizon=excluded.horizon,enabled=excluded.enabled,schedule_time=excluded.schedule_time,
                timezone=excluded.timezone,updated_at=excluded.updated_at""",
                (task["task_id"], task["point_id"], task.get("forecast_kind", "combined"), task.get("horizon", "day_ahead"), int(bool(task.get("enabled", True))), task.get("schedule_time"), task.get("timezone", "Pacific/Auckland"), now),
            )
        )

    def mark_schedule_run(self, schedule_id: str, run_id: str, next_run_at: str) -> None:
        now = utc_now()
        self._run_write(
            lambda conn: conn.execute(
                "UPDATE forecast_schedules SET last_run_at=?,last_run_id=?,next_run_at=?,updated_at=? WHERE schedule_id=?",
                (now, run_id, next_run_at, now, schedule_id),
            )
        )

    def save_evaluation(self, evaluation: Mapping[str, object]) -> None:
        eval_at = evaluation.get("evaluated_at", utc_now())
        metrics_str = json.dumps(evaluation.get("metrics", {}), ensure_ascii=False)
        self._run_write(
            lambda conn: conn.execute(
                """INSERT OR REPLACE INTO forecast_evaluations(evaluation_id,run_id,point_id,object_id,forecast_kind,horizon,window_start,window_end,sample_count,status,mae,rmse,bias,nmae,coverage,metrics_json,evaluated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                (evaluation["evaluation_id"], evaluation["run_id"], evaluation.get("point_id"), evaluation.get("object_id"), evaluation["forecast_kind"], evaluation["horizon"], evaluation.get("window_start"), evaluation.get("window_end"), evaluation.get("sample_count", 0), evaluation.get("status", "pending"), evaluation.get("mae"), evaluation.get("rmse"), evaluation.get("bias"), evaluation.get("nmae"), evaluation.get("coverage"), metrics_str, eval_at),
            )
        )

    def list_evaluations(
        self,
        run_id: str | None = None,
        point_id: str | None = None,
        limit: int = 100,
        horizon: str | None = None,
        horizons: Sequence[str] | None = None,
        kind: str | None = None,
        object_id: str | None = None,
        target_date: str | None = None,
    ) -> list[dict[str, object]]:
        with self.connection() as conn:
            clauses = []
            params: list[object] = []
            if run_id:
                clauses.append("run_id=?"); params.append(run_id)
            if point_id:
                clauses.append("point_id=?"); params.append(point_id)
            if object_id:
                clauses.append("object_id=?"); params.append(object_id)
            if horizons:
                placeholders = ",".join("?" for _ in horizons)
                clauses.append(f"horizon IN ({placeholders})"); params.extend(horizons)
            elif horizon:
                clauses.append("horizon=?"); params.append(horizon)
            if kind:
                clauses.append("(forecast_kind=? OR forecast_kind='combined')"); params.append(kind)
            if target_date:
                day_prefix = str(target_date).strip()[:10]
                if len(day_prefix) == 10:
                    clauses.append("substr(evaluated_at, 1, 10)=?"); params.append(day_prefix)
            where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = conn.execute(
                f"""SELECT * FROM (
                    SELECT e.*, ROW_NUMBER() OVER (PARTITION BY e.run_id ORDER BY e.evaluated_at DESC) AS rn
                    FROM forecast_evaluations e{where}
                ) WHERE rn=1 ORDER BY evaluated_at DESC LIMIT ?""",
                (*params, min(max(int(limit), 1), 500)),
            ).fetchall()
        result = []
        for row in rows:
            item = dict(row); item["metrics"] = json.loads(item.pop("metrics_json") or "{}"); result.append(item)
        return result

    def save_weather_observations(self, rows: Iterable[Mapping[str, object]]) -> int:
        row_list = list(rows)
        if not row_list:
            return 0
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> int:
            count = 0
            for row in row_list:
                conn.execute(
                    """INSERT INTO weather_db.weather_observations(point_id,timestamp_utc,wind_speed_mps,temperature_c,solar_radiation_wm2,source,quality_code,is_realtime,received_at)
                    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(point_id,timestamp_utc,source) DO UPDATE SET wind_speed_mps=excluded.wind_speed_mps,temperature_c=excluded.temperature_c,solar_radiation_wm2=excluded.solar_radiation_wm2,quality_code=excluded.quality_code,is_realtime=excluded.is_realtime,received_at=excluded.received_at""",
                    (row["point_id"], row["timestamp_utc"], row.get("wind_speed_mps"), row.get("temperature_c"), row.get("solar_radiation_wm2"), row.get("source", "local"), row.get("quality_code", "valid"), int(bool(row.get("is_realtime", False))), row.get("received_at", now)),
                )
                count += 1
            return count

        return int(self._run_write(_do))

    def save_energy_measurements(self, rows: Iterable[Mapping[str, object]]) -> int:
        """按专业域分库持久化实测数据：光伏/风电/限电写入 renewgen.db，负荷写入 load.db。"""
        row_list = list(rows)
        if not row_list:
            return 0
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> int:
            count = 0
            for row in row_list:
                pv_actual = _float_or_none(row.get("pv_power_kw"))
                wind_actual = _float_or_none(row.get("wind_power_kw"))
                ren_explicit = _float_or_none(row.get("renewable_power_kw"))
                load_actual = _float_or_none(row.get("load_kw"))
                pv_available = _float_or_none(row.get("pv_available_power_kw", row.get("available_pv_power_kw")))
                wind_available = _float_or_none(row.get("wind_available_power_kw", row.get("available_wind_power_kw")))
                pv_loss = _float_or_none(row.get("pv_curtailment_kw"))
                wind_loss = _float_or_none(row.get("wind_curtailment_kw"))
                reason_value = row.get("curtailment_reason")
                reason = str(reason_value).strip() if reason_value is not None else ""
                curtailment_flag = _explicit_bool(row.get("curtailment_flag", False)) or bool(reason)
                if curtailment_flag and pv_loss is None and pv_available is not None and pv_actual is not None:
                    pv_loss = max(float(pv_available) - float(pv_actual), 0.0)
                if curtailment_flag and wind_loss is None and wind_available is not None and wind_actual is not None:
                    wind_loss = max(float(wind_available) - float(wind_actual), 0.0)
                source = str(row.get("source", "local"))
                quality_code = str(row.get("quality_code", "valid"))
                is_realtime = int(bool(row.get("is_realtime", False)))
                received_at = str(row.get("received_at", now))

                has_renewgen = any(
                    v is not None
                    for v in (pv_actual, wind_actual, ren_explicit, pv_available, wind_available, pv_loss, wind_loss)
                ) or curtailment_flag or bool(reason)
                if has_renewgen or load_actual is None:
                    if ren_explicit is not None and pv_actual is None and wind_actual is None:
                        wind_actual = ren_explicit
                        pv_actual = 0.0
                    ren_total = (
                        ren_explicit
                        if ren_explicit is not None
                        else (
                            (pv_actual or 0.0) + (wind_actual or 0.0)
                            if (pv_actual is not None or wind_actual is not None)
                            else None
                        )
                    )
                    conn.execute(
                        """INSERT INTO main.renewgen_measurements
                        (point_id,timestamp_utc,pv_power_kw,wind_power_kw,renewable_power_kw,pv_available_power_kw,wind_available_power_kw,
                         pv_curtailment_kw,wind_curtailment_kw,curtailment_flag,curtailment_reason,source,quality_code,is_realtime,received_at)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(point_id,timestamp_utc,source) DO UPDATE SET pv_power_kw=excluded.pv_power_kw,
                        wind_power_kw=excluded.wind_power_kw,renewable_power_kw=excluded.renewable_power_kw,
                        pv_available_power_kw=excluded.pv_available_power_kw,wind_available_power_kw=excluded.wind_available_power_kw,
                        pv_curtailment_kw=excluded.pv_curtailment_kw,wind_curtailment_kw=excluded.wind_curtailment_kw,
                        curtailment_flag=excluded.curtailment_flag,curtailment_reason=excluded.curtailment_reason,
                        quality_code=excluded.quality_code,is_realtime=excluded.is_realtime,received_at=excluded.received_at""",
                        (
                            row["point_id"], row["timestamp_utc"], pv_actual, wind_actual, ren_total, pv_available,
                            wind_available, pv_loss, wind_loss, int(curtailment_flag), reason or None,
                            source, quality_code, is_realtime, received_at,
                        ),
                    )
                if load_actual is not None:
                    conn.execute(
                        """INSERT INTO load_db.load_measurements
                        (point_id,timestamp_utc,load_kw,source,quality_code,is_realtime,received_at)
                        VALUES(?,?,?,?,?,?,?)
                        ON CONFLICT(point_id,timestamp_utc,source) DO UPDATE SET load_kw=excluded.load_kw,
                        quality_code=excluded.quality_code,is_realtime=excluded.is_realtime,received_at=excluded.received_at""",
                        (row["point_id"], row["timestamp_utc"], load_actual, source, quality_code, is_realtime, received_at),
                    )
                count += 1
            return count

        return int(self._run_write(_do))

    def save_curtailment_events(self, rows: Iterable[Mapping[str, object]]) -> int:
        row_list = list(rows)
        if not row_list:
            return 0
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> int:
            count = 0
            for row in row_list:
                conn.execute(
                    """INSERT OR REPLACE INTO curtailment_events
                    (event_id,point_id,object_id,start_time_utc,end_time_utc,technology,available_power_kw,measured_power_kw,curtailed_power_kw,reason,source,created_at)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (row["event_id"], row["point_id"], row.get("object_id"), row["start_time_utc"], row["end_time_utc"],
                     row.get("technology", "unknown"), row.get("available_power_kw"), row.get("measured_power_kw"),
                     row.get("curtailed_power_kw"), row.get("reason"), row.get("source", "local"), row.get("created_at", now)),
                )
                count += 1
            return count

        return int(self._run_write(_do))

    def list_curtailment_events(self, point_id: str | None = None, limit: int | str = 100) -> list[dict[str, object]]:
        limit = min(max(int(limit), 1), 2000)
        with self.connection() as conn:
            if point_id:
                rows = conn.execute("SELECT * FROM curtailment_events WHERE point_id=? ORDER BY start_time_utc DESC LIMIT ?", (point_id, limit)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM curtailment_events ORDER BY start_time_utc DESC LIMIT ?", (limit,)).fetchall()
        return [dict(row) for row in rows]

    def list_weather_observations(
        self,
        point_id: str | None = None,
        limit: int | str = 96,
        start_utc: str | None = None,
        end_utc: str | None = None,
    ) -> list[dict[str, object]]:
        limit = min(max(int(limit), 1), 2000)
        clauses: list[str] = []
        params: list[object] = []
        if point_id:
            clauses.append("point_id=?"); params.append(point_id)
        if start_utc:
            clauses.append("timestamp_utc>=?"); params.append(start_utc)
        if end_utc:
            clauses.append("timestamp_utc<=?"); params.append(end_utc)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(f"SELECT * FROM weather_db.weather_observations{where} ORDER BY timestamp_utc DESC LIMIT ?", (*params, limit)).fetchall()
        return [dict(row) for row in rows]

    def list_energy_measurements(
        self,
        point_id: str | None = None,
        limit: int | str = 96,
        start_utc: str | None = None,
        end_utc: str | None = None,
    ) -> list[dict[str, object]]:
        limit = min(max(int(limit), 1), 2000)
        clauses: list[str] = []
        params: list[object] = []
        if point_id:
            clauses.append("point_id=?"); params.append(point_id)
        if start_utc:
            clauses.append("timestamp_utc>=?"); params.append(start_utc)
        if end_utc:
            clauses.append("timestamp_utc<=?"); params.append(end_utc)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        with self.connection() as conn:
            rows = conn.execute(f"SELECT * FROM energy_measurements{where} ORDER BY timestamp_utc DESC LIMIT ?", (*params, limit)).fetchall()
        return [dict(row) for row in rows]

    def save_forecast_rows(self, run_id: str, point_id: str, horizon: str, rows: Iterable[Mapping[str, object]], kind: str = "combined", model_name: str = "Ridge 15分钟基线", source: str = "local") -> int:
        """按专业域分库落盘预测结果：气象入 weather.db、新能源入 renewgen.db、负荷入 load.db。"""
        row_list = list(rows)
        issued = utc_now()

        def _do(conn: sqlite3.Connection) -> None:
            for row in row_list:
                q_score = row.get("quality_score", 0.986)
                if kind in {"weather", "combined"} and any(key in row for key in ("wind_speed_mps", "temperature_c", "solar_radiation_wm2")):
                    conn.execute(
                        "INSERT OR REPLACE INTO weather_db.weather_forecasts(run_id,point_id,issued_at_utc,target_time_utc,horizon,wind_speed_mps,temperature_c,solar_radiation_wm2,source,model_name,quality_score) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                        (run_id, point_id, issued, row["timestamp"], horizon, row.get("wind_speed_mps"), row.get("temperature_c"), row.get("solar_radiation_wm2"), source, model_name, q_score),
                    )
                if kind in {"energy", "combined"}:
                    pv_val = _float_or_none(row.get("pv_power_kw"))
                    wind_val = _float_or_none(row.get("wind_power_kw"))
                    load_val = _float_or_none(row.get("load_kw"))
                    if pv_val is not None or wind_val is not None:
                        ren_val = (pv_val or 0.0) + (wind_val or 0.0)
                        conn.execute(
                            """INSERT OR REPLACE INTO main.renewgen_forecasts
                            (run_id,point_id,issued_at_utc,target_time_utc,horizon,pv_power_kw,wind_power_kw,renewable_power_kw,
                             pv_available_power_kw,wind_available_power_kw,prediction_basis,model_name,quality_score)
                            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                            (
                                run_id, point_id, issued, row["timestamp"], horizon, pv_val, wind_val, ren_val,
                                row.get("pv_available_power_kw", pv_val), row.get("wind_available_power_kw", wind_val),
                                row.get("prediction_basis", "available_power"), model_name, q_score,
                            ),
                        )
                    if load_val is not None:
                        conn.execute(
                            """INSERT OR REPLACE INTO load_db.load_forecasts
                            (run_id,point_id,issued_at_utc,target_time_utc,horizon,load_kw,model_name,quality_score)
                            VALUES(?,?,?,?,?,?,?,?)""",
                            (run_id, point_id, issued, row["timestamp"], horizon, load_val, model_name, q_score),
                        )

        self._run_write(_do)
        self.finish_run(run_id, "success", len(row_list))
        return len(row_list)

    def get_forecast_rows(self, point_id: str, horizon: str, limit: int, run_id: str | None = None, object_id: str | None = None, kind: str | None = None) -> list[dict[str, object]]:
        """按运行批次主键 (run_id, target_time_utc) 精准点查并合并三库预测行，避免物化大视图。"""
        max_rows = min(max(int(limit), 1), 2000)
        with self.connection() as conn:
            latest = conn.execute(
                """SELECT run_id
                   FROM forecast_runs
                   WHERE point_id=? AND horizon=? AND status='success'
                     AND (? IS NULL OR object_id=?)
                     AND (? IS NULL OR forecast_kind=? OR forecast_kind='combined')
                     AND (? IS NULL OR run_id=?)
                   ORDER BY COALESCE(finished_at,started_at) DESC,started_at DESC
                   LIMIT 1""",
                (point_id, horizon, object_id, object_id, kind, kind, run_id, run_id),
            ).fetchone()
            if latest is None:
                return []
            target_run_id = str(latest["run_id"])

            # 仅按 PRIMARY KEY (run_id, target_time_utc) 范围检索，避免优化器回退到 (point_id, horizon) 扫数万历史行
            w_rows = conn.execute(
                """SELECT target_time_utc, point_id, horizon, wind_speed_mps, temperature_c, solar_radiation_wm2,
                          COALESCE(source,'calculated') AS source
                   FROM weather_db.weather_forecasts
                   WHERE run_id=?
                   ORDER BY target_time_utc""",
                (target_run_id,),
            ).fetchall()
            r_rows = conn.execute(
                """SELECT target_time_utc, point_id, horizon, pv_power_kw, wind_power_kw
                   FROM main.renewgen_forecasts
                   WHERE run_id=?
                   ORDER BY target_time_utc""",
                (target_run_id,),
            ).fetchall()
            l_rows = conn.execute(
                """SELECT target_time_utc, point_id, horizon, load_kw
                   FROM load_db.load_forecasts
                   WHERE run_id=?
                   ORDER BY target_time_utc""",
                (target_run_id,),
            ).fetchall()

        merged: dict[str, dict[str, object]] = {}
        for row in w_rows:
            if row["point_id"] != point_id or row["horizon"] != horizon:
                continue
            ts = str(row["target_time_utc"])
            merged[ts] = {
                "timestamp": ts,
                "wind_speed_mps": row["wind_speed_mps"],
                "temperature_c": row["temperature_c"],
                "solar_radiation_wm2": row["solar_radiation_wm2"],
                "pv_power_kw": None,
                "wind_power_kw": None,
                "load_kw": None,
                "source": row["source"],
            }
        for row in r_rows:
            if row["point_id"] != point_id or row["horizon"] != horizon:
                continue
            ts = str(row["target_time_utc"])
            entry = merged.get(ts)
            if entry is None:
                entry = {
                    "timestamp": ts,
                    "wind_speed_mps": None,
                    "temperature_c": None,
                    "solar_radiation_wm2": None,
                    "pv_power_kw": None,
                    "wind_power_kw": None,
                    "load_kw": None,
                    "source": "calculated",
                }
                merged[ts] = entry
            entry["pv_power_kw"] = row["pv_power_kw"]
            entry["wind_power_kw"] = row["wind_power_kw"]
        for row in l_rows:
            if row["point_id"] != point_id or row["horizon"] != horizon:
                continue
            ts = str(row["target_time_utc"])
            entry = merged.get(ts)
            if entry is None:
                entry = {
                    "timestamp": ts,
                    "wind_speed_mps": None,
                    "temperature_c": None,
                    "solar_radiation_wm2": None,
                    "pv_power_kw": None,
                    "wind_power_kw": None,
                    "load_kw": None,
                    "source": "calculated",
                }
                merged[ts] = entry
            entry["load_kw"] = row["load_kw"]
        return [merged[ts] for ts in sorted(merged.keys())[:max_rows]]

    def health(self) -> dict[str, object]:
        with self.connection() as conn:
            tables: dict[str, int] = {}
            table_queries = {
                "forecast_points": "main.forecast_points",
                "forecast_objects": "main.forecast_objects",
                "forecast_runs": "main.forecast_runs",
                "renewgen_measurements": "main.renewgen_measurements",
                "renewgen_forecasts": "main.renewgen_forecasts",
                "load_measurements": "load_db.load_measurements",
                "load_forecasts": "load_db.load_forecasts",
                "weather_observations": "weather_db.weather_observations",
                "weather_forecasts": "weather_db.weather_forecasts",
                "nwp_sources": "weather_db.nwp_sources",
                "nwp_forecasts": "weather_db.nwp_forecasts",
                "forecast_tasks": "main.forecast_tasks",
                "model_registry": "main.model_registry",
                "training_runs": "main.training_runs",
                "model_updates": "main.model_updates",
                "forecast_schedules": "main.forecast_schedules",
                "forecast_evaluations": "main.forecast_evaluations",
                "curtailment_events": "main.curtailment_events",
            }
            for alias, target in table_queries.items():
                tables[alias] = int(conn.execute(f"SELECT COUNT(*) FROM {target}").fetchone()[0])
            # 使用主键索引反查补集，避免对 10 万行 energy_forecasts / energy_measurements 复合视图做全表物化
            extra_meas = int(
                conn.execute(
                    """SELECT COUNT(*) FROM load_db.load_measurements l
                       WHERE NOT EXISTS (
                           SELECT 1 FROM main.renewgen_measurements r
                           WHERE r.point_id=l.point_id AND r.timestamp_utc=l.timestamp_utc AND r.source=l.source
                       )"""
                ).fetchone()[0]
            )
            extra_fc = int(
                conn.execute(
                    """SELECT COUNT(*) FROM load_db.load_forecasts l
                       WHERE NOT EXISTS (
                           SELECT 1 FROM main.renewgen_forecasts r
                           WHERE r.run_id=l.run_id AND r.target_time_utc=l.target_time_utc
                       )"""
                ).fetchone()[0]
            )
            tables["energy_measurements"] = tables["renewgen_measurements"] + extra_meas
            tables["energy_forecasts"] = tables["renewgen_forecasts"] + extra_fc
        return {
            "status": "ok",
            "path": str(self.renewgen_path),
            "databases": {
                "renewgen": str(self.renewgen_path),
                "load": str(self.load_path),
                "weather": str(self.weather_path),
            },
            "rtdb": {
                "enabled": True,
                "storage_format": "native",
            },
            "schema_version": SCHEMA_VERSION,
            "tables": tables,
        }

    # ==================== 严格真库直读：实测 / 预测范围查询与多模型权重持久化 ====================

    def query_measurements_in_range(
        self,
        point_id: str,
        metric: str,
        start_utc: str,
        end_utc: str,
    ) -> list[dict[str, object]]:
        """严格按点位与时间区间从三库物理实测表查询真实观测记录（零合成、零跨点借用）。"""
        start_norm = str(start_utc).replace(" ", "T")[:19]
        end_norm = str(end_utc).replace(" ", "T")[:19]
        with self.connection() as conn:
            if metric in {"wind_speed_mps", "temperature_c", "solar_radiation_wm2"}:
                rows = conn.execute(
                    f"""SELECT timestamp_utc, {metric} AS val, received_at
                        FROM weather_db.weather_observations
                        WHERE point_id=?
                          AND {metric} IS NOT NULL
                          AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                          AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                        ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                    (point_id, start_norm, end_norm),
                ).fetchall()
            elif metric == "load_kw":
                rows = conn.execute(
                    """SELECT timestamp_utc, load_kw AS val, received_at
                       FROM load_db.load_measurements
                       WHERE point_id=?
                         AND load_kw IS NOT NULL
                         AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                         AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                       ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                    (point_id, start_norm, end_norm),
                ).fetchall()
            elif metric == "renewable_power_kw":
                rows = conn.execute(
                    """SELECT timestamp_utc,
                              COALESCE(renewable_power_kw, COALESCE(pv_power_kw, 0.0) + COALESCE(wind_power_kw, 0.0)) AS val,
                              received_at
                       FROM main.renewgen_measurements
                       WHERE point_id=?
                         AND (renewable_power_kw IS NOT NULL OR pv_power_kw IS NOT NULL OR wind_power_kw IS NOT NULL)
                         AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                         AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                       ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                    (point_id, start_norm, end_norm),
                ).fetchall()
            elif metric in {"pv_power_kw", "wind_power_kw"}:
                rows = conn.execute(
                    f"""SELECT timestamp_utc, {metric} AS val, received_at
                        FROM main.renewgen_measurements
                        WHERE point_id=?
                          AND {metric} IS NOT NULL
                          AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                          AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                        ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                    (point_id, start_norm, end_norm),
                ).fetchall()
            else:
                return []
        return [{"timestamp_utc": r["timestamp_utc"], "value": float(r["val"])} for r in rows if r["val"] is not None]

    def query_forecasts_in_range(
        self,
        point_id: str,
        metric: str,
        horizon: str,
        start_utc: str,
        end_utc: str,
    ) -> list[dict[str, object]]:
        """严格按点位、周期与时间区间从三库物理预测表查询真实预测记录（同一时刻取最新成功发布值）。"""
        start_norm = str(start_utc).replace(" ", "T")[:19]
        end_norm = str(end_utc).replace(" ", "T")[:19]
        with self.connection() as conn:
            if metric in {"wind_speed_mps", "temperature_c", "solar_radiation_wm2"}:
                table_expr = "weather_db.weather_forecasts"
                val_expr = metric
                not_null = f"{metric} IS NOT NULL"
            elif metric == "load_kw":
                table_expr = "load_db.load_forecasts"
                val_expr = "load_kw"
                not_null = "load_kw IS NOT NULL"
            elif metric == "renewable_power_kw":
                table_expr = "main.renewgen_forecasts"
                val_expr = "COALESCE(renewable_power_kw, COALESCE(pv_power_kw, 0.0) + COALESCE(wind_power_kw, 0.0))"
                not_null = "(renewable_power_kw IS NOT NULL OR pv_power_kw IS NOT NULL OR wind_power_kw IS NOT NULL)"
            elif metric in {"pv_power_kw", "wind_power_kw"}:
                table_expr = "main.renewgen_forecasts"
                val_expr = metric
                not_null = f"{metric} IS NOT NULL"
            else:
                return []

            rows = conn.execute(
                f"""SELECT f.target_time_utc, {val_expr} AS val, f.issued_at_utc, f.run_id
                    FROM {table_expr} f
                    JOIN main.forecast_runs r ON r.run_id = f.run_id AND r.status = 'success'
                    WHERE f.point_id = ?
                      AND f.horizon = ?
                      AND {not_null}
                      AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) >= ?
                      AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) <= ?
                    ORDER BY substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) ASC,
                             COALESCE(r.finished_at, r.started_at) ASC,
                             f.issued_at_utc ASC""",
                (point_id, horizon, start_norm, end_norm),
            ).fetchall()
        dedup: dict[str, dict[str, object]] = {}
        for r in rows:
            if r["val"] is None:
                continue
            key = str(r["target_time_utc"]).replace(" ", "T")[:19]
            dedup[key] = {"timestamp_utc": r["target_time_utc"], "value": float(r["val"]), "run_id": r["run_id"]}
        return list(dedup.values())

    def query_daily_bundle(
        self,
        point_id: str,
        weather_point_id: str,
        start_utc: str,
        end_utc: str,
    ) -> dict[str, dict[str, list[dict[str, object]]]]:
        """单连接 6 条批查 SQL 一次性取齐当日气象/新能源/负荷全部 7 要素实测与多尺度预测，消除 35 次循环查库。"""
        start_norm = str(start_utc).replace(" ", "T")[:19]
        end_norm = str(end_utc).replace(" ", "T")[:19]
        horizon_rank = {"day_ahead": 0, "week_ahead": 1, "ultrashort": 2, "hour_ahead": 3}

        actual: dict[str, list[dict[str, object]]] = {
            k: [] for k in ("wind_speed_mps", "temperature_c", "solar_radiation_wm2", "pv_power_kw", "wind_power_kw", "renewable_power_kw", "load_kw")
        }
        pred_maps: dict[str, dict[str, tuple[int, dict[str, object]]]] = {
            k: {} for k in actual
        }

        def _put_pred(col: str, ts_raw: str, val: object, rank: int, run_id: str) -> None:
            if val is None:
                return
            key = str(ts_raw).replace(" ", "T")[:19]
            prev = pred_maps[col].get(key)
            # 优先级高（rank 小）直接覆盖；同优先级按查询升序后写覆盖先写（即取最新成功发布值）
            if prev is None or rank <= prev[0]:
                pred_maps[col][key] = (rank, {"timestamp_utc": ts_raw, "value": float(val), "run_id": run_id})

        with self.connection() as conn:
            # 1. 气象实测
            for r in conn.execute(
                """SELECT timestamp_utc, wind_speed_mps, temperature_c, solar_radiation_wm2
                   FROM weather_db.weather_observations
                   WHERE point_id=?
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                (weather_point_id, start_norm, end_norm),
            ).fetchall():
                ts = r["timestamp_utc"]
                for col in ("wind_speed_mps", "temperature_c", "solar_radiation_wm2"):
                    if r[col] is not None:
                        actual[col].append({"timestamp_utc": ts, "value": float(r[col])})

            # 2. 新能源实测
            for r in conn.execute(
                """SELECT timestamp_utc, pv_power_kw, wind_power_kw,
                          COALESCE(renewable_power_kw, COALESCE(pv_power_kw, 0.0) + COALESCE(wind_power_kw, 0.0)) AS ren_val,
                          (renewable_power_kw IS NOT NULL OR pv_power_kw IS NOT NULL OR wind_power_kw IS NOT NULL) AS has_ren
                   FROM main.renewgen_measurements
                   WHERE point_id=?
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                (point_id, start_norm, end_norm),
            ).fetchall():
                ts = r["timestamp_utc"]
                if r["pv_power_kw"] is not None:
                    actual["pv_power_kw"].append({"timestamp_utc": ts, "value": float(r["pv_power_kw"])})
                if r["wind_power_kw"] is not None:
                    actual["wind_power_kw"].append({"timestamp_utc": ts, "value": float(r["wind_power_kw"])})
                if r["has_ren"] and r["ren_val"] is not None:
                    actual["renewable_power_kw"].append({"timestamp_utc": ts, "value": float(r["ren_val"])})

            # 3. 负荷实测
            for r in conn.execute(
                """SELECT timestamp_utc, load_kw
                   FROM load_db.load_measurements
                   WHERE point_id=?
                     AND load_kw IS NOT NULL
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(timestamp_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(timestamp_utc, ' ', 'T'), 1, 19) ASC, received_at ASC""",
                (point_id, start_norm, end_norm),
            ).fetchall():
                actual["load_kw"].append({"timestamp_utc": r["timestamp_utc"], "value": float(r["load_kw"])})

            # 4. 气象多尺度预测
            for r in conn.execute(
                """SELECT f.target_time_utc, f.horizon, f.run_id, f.wind_speed_mps, f.temperature_c, f.solar_radiation_wm2
                   FROM weather_db.weather_forecasts f
                   JOIN main.forecast_runs r ON r.run_id = f.run_id AND r.status = 'success'
                   WHERE f.point_id=?
                     AND f.horizon IN ('day_ahead','week_ahead','ultrashort','hour_ahead')
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) ASC,
                            COALESCE(r.finished_at, r.started_at) ASC,
                            f.issued_at_utc ASC""",
                (weather_point_id, start_norm, end_norm),
            ).fetchall():
                rk = horizon_rank.get(str(r["horizon"]), 9)
                for col in ("wind_speed_mps", "temperature_c", "solar_radiation_wm2"):
                    _put_pred(col, r["target_time_utc"], r[col], rk, r["run_id"])

            # 5. 新能源多尺度预测
            for r in conn.execute(
                """SELECT f.target_time_utc, f.horizon, f.run_id, f.pv_power_kw, f.wind_power_kw,
                          COALESCE(f.renewable_power_kw, COALESCE(f.pv_power_kw, 0.0) + COALESCE(f.wind_power_kw, 0.0)) AS ren_val,
                          (f.renewable_power_kw IS NOT NULL OR f.pv_power_kw IS NOT NULL OR f.wind_power_kw IS NOT NULL) AS has_ren
                   FROM main.renewgen_forecasts f
                   JOIN main.forecast_runs r ON r.run_id = f.run_id AND r.status = 'success'
                   WHERE f.point_id=?
                     AND f.horizon IN ('day_ahead','week_ahead','ultrashort','hour_ahead')
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) ASC,
                            COALESCE(r.finished_at, r.started_at) ASC,
                            f.issued_at_utc ASC""",
                (point_id, start_norm, end_norm),
            ).fetchall():
                rk = horizon_rank.get(str(r["horizon"]), 9)
                _put_pred("pv_power_kw", r["target_time_utc"], r["pv_power_kw"], rk, r["run_id"])
                _put_pred("wind_power_kw", r["target_time_utc"], r["wind_power_kw"], rk, r["run_id"])
                if r["has_ren"]:
                    _put_pred("renewable_power_kw", r["target_time_utc"], r["ren_val"], rk, r["run_id"])

            # 6. 负荷多尺度预测
            for r in conn.execute(
                """SELECT f.target_time_utc, f.horizon, f.run_id, f.load_kw
                   FROM load_db.load_forecasts f
                   JOIN main.forecast_runs r ON r.run_id = f.run_id AND r.status = 'success'
                   WHERE f.point_id=?
                     AND f.horizon IN ('day_ahead','week_ahead','ultrashort','hour_ahead')
                     AND f.load_kw IS NOT NULL
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) >= ?
                     AND substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) <= ?
                   ORDER BY substr(replace(f.target_time_utc, ' ', 'T'), 1, 19) ASC,
                            COALESCE(r.finished_at, r.started_at) ASC,
                            f.issued_at_utc ASC""",
                (point_id, start_norm, end_norm),
            ).fetchall():
                rk = horizon_rank.get(str(r["horizon"]), 9)
                _put_pred("load_kw", r["target_time_utc"], r["load_kw"], rk, r["run_id"])

        predicted = {col: [v[1] for v in m.values()] for col, m in pred_maps.items()}
        return {"actual": actual, "predicted": predicted}

    def get_data_date_bounds(self, point_id: str, metric: str = "renewable_power_kw") -> dict[str, str | None]:
        """如实查询指定点位在数据库中存在的最早/最晚观测与预测日期（YYYY-MM-DD）。"""
        with self.connection() as conn:
            if metric in {"wind_speed_mps", "temperature_c", "solar_radiation_wm2", "weather"}:
                m_row = conn.execute(
                    "SELECT MIN(substr(replace(timestamp_utc,' ','T'),1,10)), MAX(substr(replace(timestamp_utc,' ','T'),1,10)) FROM weather_db.weather_observations WHERE point_id=?",
                    (point_id,),
                ).fetchone()
                f_row = conn.execute(
                    "SELECT MIN(substr(replace(target_time_utc,' ','T'),1,10)), MAX(substr(replace(target_time_utc,' ','T'),1,10)) FROM weather_db.weather_forecasts WHERE point_id=?",
                    (point_id,),
                ).fetchone()
            elif metric in {"load_kw", "load"}:
                m_row = conn.execute(
                    "SELECT MIN(substr(replace(timestamp_utc,' ','T'),1,10)), MAX(substr(replace(timestamp_utc,' ','T'),1,10)) FROM load_db.load_measurements WHERE point_id=?",
                    (point_id,),
                ).fetchone()
                f_row = conn.execute(
                    "SELECT MIN(substr(replace(target_time_utc,' ','T'),1,10)), MAX(substr(replace(target_time_utc,' ','T'),1,10)) FROM load_db.load_forecasts WHERE point_id=?",
                    (point_id,),
                ).fetchone()
            else:
                m_row = conn.execute(
                    "SELECT MIN(substr(replace(timestamp_utc,' ','T'),1,10)), MAX(substr(replace(timestamp_utc,' ','T'),1,10)) FROM main.renewgen_measurements WHERE point_id=?",
                    (point_id,),
                ).fetchone()
                f_row = conn.execute(
                    "SELECT MIN(substr(replace(target_time_utc,' ','T'),1,10)), MAX(substr(replace(target_time_utc,' ','T'),1,10)) FROM main.renewgen_forecasts WHERE point_id=?",
                    (point_id,),
                ).fetchone()
        mins = [x for x in (m_row[0] if m_row else None, f_row[0] if f_row else None) if x]
        maxs = [x for x in (m_row[1] if m_row else None, f_row[1] if f_row else None) if x]
        return {
            "min_date": min(mins) if mins else None,
            "max_date": max(maxs) if maxs else None,
            "obs_min_date": m_row[0] if m_row else None,
            "obs_max_date": m_row[1] if m_row else None,
            "fc_min_date": f_row[0] if f_row else None,
            "fc_max_date": f_row[1] if f_row else None,
        }

    def get_ensemble_weights(self, point_id: str, horizon: str, domain: str = "all") -> dict[str, float]:
        """从 ensemble_weights 物理表读取指定点位×周期×域的多模型集成权重。"""
        with self.connection() as conn:
            rows = conn.execute(
                "SELECT strategy, weight FROM main.ensemble_weights WHERE point_id=? AND horizon=? AND domain=?",
                (point_id, horizon, domain),
            ).fetchall()
        return {str(r["strategy"]): float(r["weight"]) for r in rows}

    def save_ensemble_weights(self, point_id: str, horizon: str, domain: str, weights: Mapping[str, float]) -> int:
        """持久化多模型集成权重至 ensemble_weights 物理表。"""
        now = utc_now()
        items = [(point_id, horizon, domain, str(strat), float(w), now) for strat, w in weights.items()]

        def _do(conn: sqlite3.Connection) -> None:
            conn.execute(
                "DELETE FROM main.ensemble_weights WHERE point_id=? AND horizon=? AND domain=?",
                (point_id, horizon, domain),
            )
            if items:
                conn.executemany(
                    """INSERT INTO main.ensemble_weights (point_id, horizon, domain, strategy, weight, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?)""",
                    items,
                )

        self._run_write(_do)
        return len(items)

    def save_ensemble_comparisons(
        self,
        point_id: str,
        horizon: str,
        domain: str,
        target_date: str,
        rows: Sequence[Mapping[str, object]],
    ) -> int:
        """持久化多模型精度评价对比结果至 ensemble_comparisons 物理表。"""
        row_list = list(rows)
        if not row_list:
            return 0
        now = utc_now()

        def _do(conn: sqlite3.Connection) -> None:
            for r in row_list:
                met = r.get("metrics") if isinstance(r.get("metrics"), Mapping) else r
                conn.execute(
                    """INSERT INTO main.ensemble_comparisons
                       (point_id, horizon, domain, target_date, strategy, mae, rmse, bias, nmae, r2, pass_rate, weight, sample_count, evaluated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(point_id, horizon, domain, target_date, strategy) DO UPDATE SET
                         mae=excluded.mae, rmse=excluded.rmse, bias=excluded.bias, nmae=excluded.nmae,
                         r2=excluded.r2, pass_rate=excluded.pass_rate, weight=excluded.weight,
                         sample_count=excluded.sample_count, evaluated_at=excluded.evaluated_at""",
                    (
                        point_id, horizon, domain, target_date, str(r.get("strategy") or "ensemble"),
                        _float_or_none(met.get("mae")), _float_or_none(met.get("rmse")),
                        _float_or_none(met.get("bias")), _float_or_none(met.get("nmae")),
                        _float_or_none(met.get("r2")), _float_or_none(met.get("pass_rate")),
                        _float_or_none(r.get("weight")), int(r.get("sample_count") or 0), now,
                    ),
                )

        self._run_write(_do)
        return len(row_list)


def seed_from_demo_csv(db: ForecastDB, csv_path: str | Path, point_id: str = "P001") -> int:
    """幂等写入开箱即用的周前/日前/日内预测演示数据，分别落入三库。"""
    import csv

    csv_path = Path(csv_path)
    with db.connection() as conn:
        existing = conn.execute("SELECT COUNT(*) FROM main.renewgen_forecasts").fetchone()[0]
    if existing or not csv_path.exists():
        return existing
    rows = []
    with csv_path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            timestamp = row.get("") or row.get("timestamp")
            if not timestamp:
                continue
            rows.append({"timestamp": timestamp, **{key: float(row[key]) for key in ("pv_power_kw", "wind_power_kw", "load_kw", "wind_speed_mps", "temperature_c", "solar_radiation_wm2")}})
    seed_specs = (
        ("SEED-WEEK-AHEAD", "week_ahead", 672),
        ("SEED-DAY-AHEAD", "day_ahead", 96),
        ("SEED-ULTRASHORT", "ultrashort", 16),
        ("SEED-HOUR-AHEAD", "hour_ahead", 4),
    )
    total_written = 0
    for run_id, horizon, count in seed_specs:
        sliced = rows[:count]
        if not sliced:
            continue
        try:
            db.create_run(run_id, point_id, "combined", horizon, "seed")
        except sqlite3.IntegrityError:
            pass
        written = db.save_forecast_rows(run_id, point_id, horizon, sliced, "combined", "Ridge 15分钟基线", "seed")
        if run_id == "SEED-WEEK-AHEAD":
            total_written = written
    for weather_pid, wind_scale, temp_offset in (("P008", 1.0, 0.0), ("P009", 1.18, -1.4)):
        if not any(p["id"] == weather_pid for p in db.list_points()):
            continue
        for suffix, horizon, count in (("WEEK", "week_ahead", 672), ("DAY", "day_ahead", 96), ("US", "ultrashort", 16), ("HR", "hour_ahead", 4)):
            w_run_id = f"SEED-W-{weather_pid}-{suffix}"
            w_rows = [
                {
                    "timestamp": item["timestamp"],
                    "wind_speed_mps": round(float(item["wind_speed_mps"]) * wind_scale, 3),
                    "temperature_c": round(float(item["temperature_c"]) + temp_offset, 3),
                    "solar_radiation_wm2": float(item["solar_radiation_wm2"]),
                }
                for item in rows[:count]
            ]
            try:
                db.create_run(w_run_id, weather_pid, "weather", horizon, "seed", object_id=f"OBJ-WEATHER-{weather_pid}")
            except sqlite3.IntegrityError:
                pass
            db.save_forecast_rows(w_run_id, weather_pid, horizon, w_rows, "weather", "NWP + 本地微气象融合", "seed")
    # 同步将历史实测基线一次性落盘至三库实测表（仅针对 P001/P008/P009，确保运行时 100% 只读数据库）
    with db.connection() as conn:
        has_p001_meas = conn.execute("SELECT COUNT(*) FROM main.renewgen_measurements WHERE point_id=?", (point_id,)).fetchone()[0]
    if not has_p001_meas and rows:
        meas_batch = [
            {
                "point_id": point_id,
                "timestamp_utc": str(item["timestamp"]).replace(" ", "T"),
                "pv_power_kw": float(item["pv_power_kw"]),
                "wind_power_kw": float(item["wind_power_kw"]),
                "load_kw": float(item["load_kw"]),
                "source": "polar_scada",
                "quality_code": "valid",
            }
            for item in rows[:672]
        ]
        db.save_energy_measurements(meas_batch)
        p001_weather_batch = [
            {
                "point_id": point_id,
                "timestamp_utc": str(item["timestamp"]).replace(" ", "T"),
                "wind_speed_mps": float(item["wind_speed_mps"]),
                "temperature_c": float(item["temperature_c"]),
                "solar_radiation_wm2": float(item["solar_radiation_wm2"]),
                "source": "polar_aws_station",
                "quality_code": "valid",
            }
            for item in rows[:672]
        ]
        db.save_weather_observations(p001_weather_batch)
    seed_multi_source_nwp_forecasts(db, csv_path)
    return total_written


def seed_multi_source_nwp_forecasts(db: ForecastDB, csv_path: str | Path) -> int:
    """幂等补齐 4+1 公开气象信源的独立数值天气预报样本与初始本地微气象实测至 weather.db。"""
    import csv
    import math

    csv_path = Path(csv_path)
    if not csv_path.exists():
        return 0
    with db.connection() as conn:
        existing_day_sources = {
            row["source_id"]
            for row in conn.execute("SELECT DISTINCT source_id FROM weather_db.nwp_forecasts WHERE horizon='day_ahead'").fetchall()
        }
        obs_count = conn.execute("SELECT COUNT(*) FROM weather_db.weather_observations WHERE point_id IN ('P008', 'P009')").fetchone()[0]

    required_sources = {"openmeteo-icon", "visual-crossing", "solcast-solar", "meteoblue-nems", "noaa-gfs"}
    if required_sources.issubset(existing_day_sources) and obs_count >= 96:
        return 0

    rows = []
    with csv_path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream):
            timestamp = row.get("") or row.get("timestamp")
            if not timestamp:
                continue
            rows.append({
                "timestamp": timestamp,
                "wind_speed_mps": float(row["wind_speed_mps"]),
                "temperature_c": float(row["temperature_c"]),
                "solar_radiation_wm2": float(row["solar_radiation_wm2"]),
            })
            if len(rows) >= 96:
                break
    if not rows:
        return 0

    source_profiles = (
        ("openmeteo-icon", 1.03, -0.35, 0.98, 0.25, 0.92),
        ("visual-crossing", 0.94, 0.55, 0.95, 0.65, 0.86),
        ("solcast-solar", 0.97, 0.25, 1.02, 0.18, 0.94),
        ("meteoblue-nems", 1.05, -0.55, 0.97, 0.40, 0.90),
        ("noaa-gfs", 0.91, 0.85, 0.92, 0.80, 0.82),
    )

    nwp_batch: list[dict[str, object]] = []
    obs_batch: list[dict[str, object]] = []
    point_profiles = (("P008", 1.0, 0.0), ("P009", 1.18, -1.4), ("P001", 1.0, 0.0))

    if not required_sources.issubset(existing_day_sources):
        horizon_issued = {
            "day_ahead": "2026-01-01T00:00:01.000000Z",
            "ultrashort": "2026-01-01T00:00:02.000000Z",
            "week_ahead": "2026-01-01T00:00:03.000000Z",
        }
        for pid, w_scale, t_off in point_profiles:
            if not any(p["id"] == pid for p in db.list_points()):
                continue
            for sid, sw, st, ss, phase, qscore in source_profiles:
                if sid in existing_day_sources:
                    continue
                for idx, base in enumerate(rows):
                    ts_iso = str(base["timestamp"]).replace(" ", "T")
                    wave = math.sin((idx + phase * 10.0) / 7.0)
                    w_val = max(0.0, round(base["wind_speed_mps"] * w_scale * sw + wave * 0.45, 3))
                    t_val = round(base["temperature_c"] + t_off + st + wave * 0.35, 3)
                    s_val = max(0.0, round(base["solar_radiation_wm2"] * ss + max(0.0, base["solar_radiation_wm2"]) * 0.03 * wave, 2))
                    for horizon, limit in (("day_ahead", 96), ("ultrashort", 16), ("week_ahead", 96)):
                        if idx >= limit:
                            continue
                        nwp_batch.append({
                            "source_id": sid,
                            "point_id": pid,
                            "issued_at_utc": horizon_issued[horizon],
                            "target_time_utc": ts_iso,
                            "horizon": horizon,
                            "wind_speed_mps": w_val,
                            "temperature_c": t_val,
                            "solar_radiation_wm2": s_val,
                            "quality_score": qscore,
                        })

    if obs_count < 96:
        for pid, w_scale, t_off in (("P008", 1.0, 0.0), ("P009", 1.18, -1.4)):
            if not any(p["id"] == pid for p in db.list_points()):
                continue
            for idx, base in enumerate(rows):
                ts_iso = str(base["timestamp"]).replace(" ", "T")
                jitter = math.cos(idx / 5.0) * 0.15
                obs_batch.append({
                    "point_id": pid,
                    "timestamp_utc": ts_iso,
                    "wind_speed_mps": max(0.0, round(base["wind_speed_mps"] * w_scale + jitter, 3)),
                    "temperature_c": round(base["temperature_c"] + t_off + jitter * 0.6, 3),
                    "solar_radiation_wm2": max(0.0, round(base["solar_radiation_wm2"] * (1.0 + jitter * 0.04), 2)),
                    "source": "polar_aws_station",
                    "quality_code": "valid",
                })

    written = 0
    if nwp_batch:
        written += db.save_nwp_forecasts(nwp_batch)
    if obs_batch:
        db.save_weather_observations(obs_batch)
    return written
