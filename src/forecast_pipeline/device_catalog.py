"""只读解析秦岭站设备模型数据库（devices.db），为新能源与负荷预测点提供风电、光伏、负荷设备目录。

严禁对外部模型库 devices.db 执行任何写入操作，所有连接均采用 SQLite 只读 URI 模式（mode=ro）。
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path

from . import config as app_config


def _resolve_default_paths(
    cfg: app_config.RuntimeConfig | None = None,
) -> tuple[Path, tuple[Path, ...]]:
    """根据当前运行配置（未显式覆盖路径时兼容环境变量）解析设备库与 SAMP 候选路径。"""
    active = cfg if cfg is not None else app_config.get_config()
    if active.path_overridden:
        devices_db = active.devices_db_path
    else:
        devices_db = Path(os.environ.get("FORECAST_DEVICES_DB_PATH", str(active.devices_db_path)))
    return devices_db, active.samp_define_candidates


DEFAULT_DEVICES_DB_PATH: Path
DEFAULT_SAMP_DEFINE_CANDIDATES: tuple[Path, ...]


def _sync_default_paths(cfg: app_config.RuntimeConfig | None = None) -> None:
    """在运行时工作区或场景配置更新时同步设备库与 SAMP 默认路径。"""
    global DEFAULT_DEVICES_DB_PATH, DEFAULT_SAMP_DEFINE_CANDIDATES
    DEFAULT_DEVICES_DB_PATH, DEFAULT_SAMP_DEFINE_CANDIDATES = _resolve_default_paths(cfg)


_sync_default_paths()
app_config.register_config_listener(_sync_default_paths)


def _read_rtdb_table(conn: sqlite3.Connection, table_name: str) -> list[dict[str, object]]:
    """按 rtdb_schema_columns 元数据读取 classic RTDB（rtdb_data_*）或原生表的全部行。"""
    exists_data = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (f"rtdb_data_{table_name}",),
    ).fetchone()
    if exists_data:
        col_rows = conn.execute(
            "SELECT ordinal, eng_name FROM rtdb_schema_columns WHERE table_name=? ORDER BY ordinal",
            (table_name,),
        ).fetchall()
        if not col_rows:
            return []
        col_names = [str(r["eng_name"]) for r in col_rows]
        raw_rows = conn.execute(f'SELECT * FROM "rtdb_data_{table_name}" ORDER BY _pos').fetchall()
        result: list[dict[str, object]] = []
        for row in raw_rows:
            item: dict[str, object] = {}
            for idx, name in enumerate(col_names):
                key = f"c{idx}"
                if key in row.keys():
                    item[name] = row[key]
            result.append(item)
        return result

    exists_native = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table_name,),
    ).fetchone()
    if exists_native:
        return [dict(r) for r in conn.execute(f'SELECT * FROM "{table_name}"').fetchall()]
    return []


def _to_float(value: object, default: float = 0.0) -> float:
    try:
        return float(value) if value is not None else default
    except (TypeError, ValueError):
        return default


def load_model_devices(
    domain: str | None = None,
    db_path: str | Path | None = None,
) -> dict[str, object]:
    """从 devices.db 只读加载新能源（风电/光伏）与负荷设备目录及分组树。"""
    target_path = Path(db_path) if db_path is not None else DEFAULT_DEVICES_DB_PATH
    if not target_path.is_file():
        return {
            "status": "missing",
            "db_path": str(target_path),
            "model_name": app_config.get_config().scene,
            "domain": domain or "all",
            "groups": [],
            "devices": [],
        }

    uri = f"file:{target_path.resolve().as_posix()}?mode=ro"
    conn = sqlite3.connect(uri, uri=True, timeout=5.0)
    conn.row_factory = sqlite3.Row
    try:
        models = _read_rtdb_table(conn, "Model")
        model_meta = models[0] if models else {}
        ac_gens = {int(r["idx"]): r for r in _read_rtdb_table(conn, "ACGenerator") if r.get("idx") is not None}
        dc_gens = {int(r["idx"]): r for r in _read_rtdb_table(conn, "DCGenerator") if r.get("idx") is not None}

        wind_devices: list[dict[str, object]] = []
        for row in _read_rtdb_table(conn, "ACWindGen"):
            idx = int(row.get("idx") or 0)
            gen_idx = int(row.get("idx_acgenerator") or 0)
            gen = ac_gens.get(gen_idx, {})
            rated = _to_float(gen.get("rated_capacity"), _to_float(gen.get("p_max"), 0.0))
            wind_devices.append({
                "device_id": f"ACWindGen:{idx}",
                "table": "ACWindGen",
                "idx": idx,
                "name": str(gen.get("name") or f"交流风电-{idx}"),
                "category": "wind",
                "category_label": "风电设备",
                "dev_type": str(gen.get("dev_type") or "ac-wind-source"),
                "node": gen.get("node"),
                "rated_kw": round(rated, 2),
                "run_stat": int(gen.get("run_stat") or 0),
                "specs": {
                    "model": row.get("wind_turbine_model") or "",
                    "cut_in_mps": _to_float(row.get("cut_in_wind_speed"), 3.0),
                    "rated_mps": _to_float(row.get("rated_wind_speed"), 12.0),
                    "cut_out_mps": _to_float(row.get("cut_out_wind_speed"), 25.0),
                    "rotor_diameter_m": _to_float(row.get("rotor_diameter"), 0.0),
                    "hub_height_m": _to_float(row.get("hub_height"), 0.0),
                },
            })

        pv_devices: list[dict[str, object]] = []
        for row in _read_rtdb_table(conn, "ACPVGen"):
            idx = int(row.get("idx") or 0)
            gen_idx = int(row.get("idx_acgenerator") or 0)
            gen = ac_gens.get(gen_idx, {})
            rated = _to_float(gen.get("rated_capacity"), _to_float(gen.get("p_max"), 0.0))
            pv_devices.append({
                "device_id": f"ACPVGen:{idx}",
                "table": "ACPVGen",
                "idx": idx,
                "name": str(gen.get("name") or f"交流光伏-{idx}"),
                "category": "pv",
                "category_label": "光伏设备",
                "dev_type": str(gen.get("dev_type") or "ac-pv-source"),
                "node": gen.get("node"),
                "rated_kw": round(rated, 2),
                "run_stat": int(gen.get("run_stat") or 0),
                "specs": {
                    "model": row.get("pv_module_model") or "",
                    "efficiency": _to_float(row.get("module_efficiency"), 0.21),
                    "array_area_m2": _to_float(row.get("array_area"), 0.0),
                    "mppt_count": int(row.get("mppt_count") or 0),
                },
            })
        for row in _read_rtdb_table(conn, "DCPVGen"):
            idx = int(row.get("idx") or 0)
            gen_idx = int(row.get("idx_dcgenerator") or 0)
            gen = dc_gens.get(gen_idx, {})
            rated = _to_float(gen.get("rated_capacity"), _to_float(gen.get("p_max"), 0.0))
            pv_devices.append({
                "device_id": f"DCPVGen:{idx}",
                "table": "DCPVGen",
                "idx": idx,
                "name": str(gen.get("name") or f"直流光伏-{idx}"),
                "category": "pv",
                "category_label": "光伏设备",
                "dev_type": str(gen.get("dev_type") or "dc-pv-source"),
                "node": gen.get("node"),
                "rated_kw": round(rated, 2),
                "run_stat": int(gen.get("run_stat") or 0),
                "specs": {
                    "model": row.get("pv_module_model") or "",
                    "efficiency": _to_float(row.get("module_efficiency"), 0.25),
                    "array_area_m2": _to_float(row.get("array_area"), 0.0),
                    "mppt_count": int(row.get("mppt_count") or 0),
                },
            })

        ac_loads: list[dict[str, object]] = []
        for row in _read_rtdb_table(conn, "ACLoad"):
            idx = int(row.get("idx") or 0)
            pbase = _to_float(row.get("pbase"), 0.0)
            pset = _to_float(row.get("p_set"), 0.0)
            rated = max(pbase, pset, _to_float(row.get("rated_capacity"), 0.0))
            ac_loads.append({
                "device_id": f"ACLoad:{idx}",
                "table": "ACLoad",
                "idx": idx,
                "name": str(row.get("name") or f"交流负荷-{idx}"),
                "category": "ac_load",
                "category_label": "交流负荷",
                "dev_type": str(row.get("dev_type") or "ac-load"),
                "node": row.get("node"),
                "rated_kw": round(rated, 2),
                "run_stat": int(row.get("run_stat") or 0),
                "specs": {
                    "pbase_kw": round(pbase, 2),
                    "p_set_kw": round(pset, 2),
                    "qbase_kvar": round(_to_float(row.get("qbase"), 0.0), 2),
                },
            })

        dc_loads: list[dict[str, object]] = []
        for row in _read_rtdb_table(conn, "DCLoad"):
            idx = int(row.get("idx") or 0)
            rated = max(_to_float(row.get("rated_capacity"), 0.0), _to_float(row.get("p_max"), 0.0), _to_float(row.get("pbase"), 0.0))
            dc_loads.append({
                "device_id": f"DCLoad:{idx}",
                "table": "DCLoad",
                "idx": idx,
                "name": str(row.get("name") or f"直流负荷-{idx}"),
                "category": "dc_load",
                "category_label": "直流负荷",
                "dev_type": str(row.get("dev_type") or "dc-load"),
                "node": row.get("node"),
                "rated_kw": round(rated, 2),
                "run_stat": int(row.get("run_stat") or 0),
                "specs": {
                    "p_max_kw": round(_to_float(row.get("p_max"), 0.0), 2),
                    "rated_kw": round(rated, 2),
                },
            })

        hydro_loads: list[dict[str, object]] = []
        for row in _read_rtdb_table(conn, "HydroLoad"):
            idx = int(row.get("idx") or 0)
            flow = _to_float(row.get("flow_set"), 0.0)
            hydro_loads.append({
                "device_id": f"HydroLoad:{idx}",
                "table": "HydroLoad",
                "idx": idx,
                "name": str(row.get("name") or f"氢能负荷-{idx}"),
                "category": "hydro_load",
                "category_label": "氢能负荷",
                "dev_type": str(row.get("dev_type") or "hydro-load"),
                "node": row.get("node"),
                "rated_kw": round(flow * 100.0, 2),
                "run_stat": int(row.get("run_stat") or 0),
                "specs": {
                    "flow_set": flow,
                },
            })
    finally:
        conn.close()

    ren_groups = [
        {"group_id": "wind", "label": "风电设备", "devices": wind_devices},
        {"group_id": "pv", "label": "光伏设备", "devices": pv_devices},
    ]
    load_groups = [
        {"group_id": "ac_load", "label": "交流负荷", "devices": ac_loads},
        {"group_id": "dc_load", "label": "直流负荷", "devices": dc_loads},
        {"group_id": "hydro_load", "label": "氢能负荷", "devices": hydro_loads},
    ]

    if domain == "renewable":
        groups = ren_groups
    elif domain == "load":
        groups = load_groups
    else:
        groups = ren_groups + load_groups

    devices = [dev for grp in groups for dev in grp["devices"]]
    return {
        "status": "ok",
        "db_path": str(target_path),
        "model_name": str(model_meta.get("name") or app_config.get_config().scene),
        "domain": domain or "all",
        "groups": groups,
        "devices": devices,
    }


def resolve_samp_define_db_path(db_path: str | Path | None = None) -> Path | None:
    """定位 SAMP 定义库（samp_define.db），优先显式路径、未覆盖时的环境变量及工作区候选路径。"""
    if db_path is not None:
        p = Path(db_path)
        return p if p.is_file() else None
    if not app_config.get_config().path_overridden:
        env_path = os.environ.get("FORECAST_SAMP_DEFINE_DB")
        if env_path:
            p = Path(env_path)
            if p.is_file():
                return p
    for cand in DEFAULT_SAMP_DEFINE_CANDIDATES:
        if cand.is_file():
            return cand
    return None


def load_samp_points(db_path: str | Path | None = None) -> dict[str, object]:
    """只读读取 SAMP 历史采样定义库（samp_define.db）中的历史数据点位列表。"""
    target = resolve_samp_define_db_path(db_path)
    items: list[dict[str, object]] = []
    status = "missing"
    if target is not None:
        status = "ok"
        uri = f"file:{target.resolve().as_posix()}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=5.0)
        conn.row_factory = sqlite3.Row
        try:
            has_tbl = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='samp_define'"
            ).fetchone()
            if has_tbl:
                rows = conn.execute(
                    """SELECT id, samp_name, source_database, source_table,
                              target_dir, target_name, field_name, samp_time, enabled
                       FROM samp_define ORDER BY id"""
                ).fetchall()
                for r in rows:
                    items.append({
                        "samp_point_id": str(r["samp_name"]),
                        "id": int(r["id"]),
                        "name": str(r["samp_name"]),
                        "source_database": str(r["source_database"] or ""),
                        "source_table": str(r["source_table"] or ""),
                        "field_name": str(r["field_name"] or ""),
                        "samp_time": int(r["samp_time"] or 60),
                        "enabled": bool(r["enabled"]),
                        "origin": "samp_define",
                    })
        finally:
            conn.close()
    fallback_path = DEFAULT_SAMP_DEFINE_CANDIDATES[0] if DEFAULT_SAMP_DEFINE_CANDIDATES else app_config.get_config().sqldb_dir / "samp" / "samp_define.db"
    return {
        "status": status,
        "db_path": str(target) if target else str(fallback_path),
        "points": items,
    }

