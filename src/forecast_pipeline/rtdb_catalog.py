"""南极考察站新能源预测平台 · RTDB Native SQLite 目录同步与读写桥接模块。

保持物理 SQLite 业务表为唯一真实数据源（storage_format='native'），同步维护
RTDB 嵌入式目录三表（rtdb_schema_database / rtdb_schema_tables / rtdb_schema_columns），
使 renewgen.db、load.db、weather.db 均可直接被 RTDB（SQLiteDatabase native_writable=True
及 RTDB Web 管理台）原生识别、查询、修改、新增与删除。
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
from hashlib import sha256
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

IDENTIFIER = re.compile(r"^[A-Za-z_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff]*$")
NUMBER = re.compile(r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$")
TEXT_LITERAL = re.compile(r"^'(?:[^']|'')*'$")

DATABASE_LABELS: dict[str, str] = {
    "renewgen": "新能源预测数据库",
    "load": "负荷预测数据库",
    "weather": "气象预测数据库",
}

TABLE_LABELS: dict[str, str] = {
    "schema_meta": "系统元数据与配置",
    "forecast_points": "预测点位台账",
    "forecast_objects": "预测对象层次",
    "forecast_runs": "预测运行批次记录",
    "forecast_tasks": "点位调度任务定义",
    "model_registry": "模型版本注册表",
    "training_runs": "模型训练流水记录",
    "model_updates": "模型滚动修正记录",
    "forecast_schedules": "自动定时调度计划",
    "forecast_evaluations": "预测精度评价结果",
    "ensemble_weights": "多模型集成权重配置",
    "ensemble_comparisons": "多模型精度评价对比",
    "renewgen_forecasts": "新能源出力预测曲线",
    "renewgen_measurements": "新能源实测与限电数据",
    "curtailment_events": "新能源弃电事件记录",
    "load_forecasts": "负荷预测曲线",
    "load_measurements": "负荷实测功率数据",
    "weather_forecasts": "气象预测曲线",
    "weather_observations": "本地微气象实测观测",
    "nwp_sources": "多源数值天气信源配置",
    "nwp_forecasts": "多源数值天气预报缓存",
}

COLUMN_LABELS: dict[str, str] = {
    "run_id": "运行编号",
    "point_id": "预测点编号",
    "object_id": "对象编号",
    "issued_at_utc": "发布时间UTC",
    "target_time_utc": "目标时刻UTC",
    "timestamp_utc": "采样时刻UTC",
    "horizon": "预测周期",
    "pv_power_kw": "光伏功率kW",
    "wind_power_kw": "风电功率kW",
    "renewable_power_kw": "新能源总功率kW",
    "pv_available_power_kw": "光伏可用功率kW",
    "wind_available_power_kw": "风电可用功率kW",
    "pv_curtailment_kw": "弃光功率kW",
    "wind_curtailment_kw": "弃风功率kW",
    "curtailment_flag": "确认限电标记",
    "curtailment_reason": "限电原因",
    "load_kw": "负荷功率kW",
    "wind_speed_mps": "风速m/s",
    "temperature_c": "气温C",
    "solar_radiation_wm2": "太阳辐射W/m2",
    "prediction_basis": "预测口径",
    "source": "数据来源",
    "source_id": "气象信源编号",
    "model_name": "模型名称",
    "quality_score": "质量评分",
    "quality_code": "质量码",
    "is_realtime": "实时标记",
    "received_at": "入库时间",
    "device_ids_json": "关联设备清单",
    "samp_point_id": "SAMP历史点位",
    "model_id": "使用模型编号",
    "model_name": "使用模型名称",
}


def _quote_ident(name: str) -> str:
    return '"' + str(name).replace('"', '""') + '"'


def _rtdb_data_type(declaration: str) -> str:
    decl = (declaration or "").upper()
    if "INT" in decl:
        return "int"
    if any(part in decl for part in ("CHAR", "CLOB", "TEXT")):
        return "str"
    if "BLOB" in decl or not decl:
        return "blob"
    return "double"


def _parse_default_literal(default_sql: str | None, data_type: str) -> Any:
    if default_sql is None:
        return None
    raw = str(default_sql).strip()
    if data_type == "str" and TEXT_LITERAL.fullmatch(raw):
        return raw[1:-1].replace("''", "'")
    if data_type in {"int", "double"} and re.fullmatch(r"[+-]?\d+", raw):
        val = int(raw)
        if -(2**63) <= val < 2**63:
            return val
    if data_type == "double" and NUMBER.fullmatch(raw):
        val = float(raw)
        if math.isfinite(val):
            return val
    return None


def _table_definition_mapping(conn: sqlite3.Connection, table_name: str) -> dict[str, Any]:
    """根据 SQLite 物理表结构生成与 D:\\codex\\rtdb\\core\\table_schema.py 完全一致的映射字典。"""
    if not IDENTIFIER.fullmatch(table_name):
        raise ValueError(f"无法登记 RTDB 表名：{table_name}")
    # 仅保留普通物理列（hidden == 0），与 RTDB validate_native_table 保持一致
    raw_cols = [row for row in conn.execute(f"PRAGMA table_xinfo({_quote_ident(table_name)})").fetchall() if row[6] == 0]
    columns: list[dict[str, Any]] = []
    for row in raw_cols:
        col_name = str(row[1])
        col_decl = str(row[2] or "")
        default_sql = row[4]
        pk_pos = int(row[5] or 0)
        if not IDENTIFIER.fullmatch(col_name):
            raise ValueError(f"无法登记 RTDB 字段：{table_name}.{col_name}")
        data_type = _rtdb_data_type(col_decl)
        col_map: dict[str, Any] = {
            "chn_name": COLUMN_LABELS.get(col_name, col_name),
            "eng_name": col_name,
            "primary_key": bool(pk_pos),
            "data_type": data_type,
            "disp_type": data_type,
            "disp_menu": "",
        }
        default_val = _parse_default_literal(default_sql, data_type)
        if default_val is not None:
            col_map["default_value"] = default_val
        columns.append(col_map)
    if not any(col["primary_key"] for col in columns):
        raise ValueError(f"表 {table_name} 缺少主键，无法生成 RTDB 目录定义")
    return {
        "head": {
            "chn_name": TABLE_LABELS.get(table_name, table_name),
            "eng_name": table_name,
        },
        "columns": columns,
    }


def _definition_fingerprint(mapping: Mapping[str, Any]) -> str:
    return sha256(json.dumps(mapping, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def ensure_rtdb_catalog(
    conn: sqlite3.Connection,
    database_name: str,
    database_label: str | None = None,
) -> list[str]:
    """在指定 SQLite 连接中创建/同步 RTDB Native 目录三表并返回已登记的业务表名列表。"""
    eng_name = database_name if IDENTIFIER.fullmatch(database_name) else "forecast"
    chn_name = database_label or DATABASE_LABELS.get(eng_name, eng_name)

    existing_db_meta = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='rtdb_schema_database'"
    ).fetchone()
    if not existing_db_meta:
        conn.execute(
            """CREATE TABLE rtdb_schema_database (
                version INTEGER PRIMARY KEY CHECK(version=1),
                eng_name TEXT NOT NULL,
                chn_name TEXT NOT NULL,
                storage_format TEXT NOT NULL DEFAULT 'native'
            )"""
        )
    else:
        meta_cols = {row[1] for row in conn.execute("PRAGMA table_info(rtdb_schema_database)").fetchall()}
        if "storage_format" not in meta_cols:
            conn.execute("ALTER TABLE rtdb_schema_database ADD COLUMN storage_format TEXT NOT NULL DEFAULT 'native'")

    conn.execute(
        """INSERT INTO rtdb_schema_database(version, eng_name, chn_name, storage_format)
        VALUES (1, ?, ?, 'native')
        ON CONFLICT(version) DO UPDATE SET
            eng_name=excluded.eng_name,
            chn_name=excluded.chn_name,
            storage_format='native'""",
        (eng_name, chn_name),
    )

    conn.execute(
        """CREATE TABLE IF NOT EXISTS rtdb_schema_tables (
            table_name TEXT PRIMARY KEY,
            chn_name TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            fingerprint TEXT NOT NULL,
            indexes_json TEXT
        )"""
    )
    conn.execute(
        """CREATE TABLE IF NOT EXISTS rtdb_schema_columns (
            table_name TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            eng_name TEXT NOT NULL,
            chn_name TEXT NOT NULL,
            data_type TEXT NOT NULL,
            primary_key INTEGER NOT NULL CHECK(primary_key IN (0,1)),
            disp_type TEXT NOT NULL,
            disp_menu TEXT NOT NULL,
            has_default INTEGER NOT NULL CHECK(has_default IN (0,1)),
            default_json TEXT,
            PRIMARY KEY(table_name, ordinal),
            UNIQUE(table_name, eng_name),
            FOREIGN KEY(table_name) REFERENCES rtdb_schema_tables(table_name) ON DELETE CASCADE
        )"""
    )

    tables = [
        str(row[0])
        for row in conn.execute(
            """SELECT name FROM sqlite_master
               WHERE type='table'
                 AND lower(name) NOT GLOB 'sqlite_*'
                 AND lower(name) NOT GLOB 'rtdb_schema_*'
                 AND lower(name) NOT GLOB 'rtdb_web_*'
               ORDER BY name"""
        ).fetchall()
    ]
    stored = {
        str(row[0]): (int(row[1]), str(row[2]))
        for row in conn.execute("SELECT table_name, ordinal, fingerprint FROM rtdb_schema_tables").fetchall()
    }
    for removed in set(stored.keys()) - set(tables):
        conn.execute("DELETE FROM rtdb_schema_columns WHERE table_name=?", (removed,))
        conn.execute("DELETE FROM rtdb_schema_tables WHERE table_name=?", (removed,))

    for ordinal, table_name in enumerate(tables):
        mapping = _table_definition_mapping(conn, table_name)
        fp = _definition_fingerprint(mapping)
        old_ordinal, old_fp = stored.get(table_name, (None, None))
        if old_fp == fp:
            if old_ordinal != ordinal:
                conn.execute("UPDATE rtdb_schema_tables SET ordinal=? WHERE table_name=?", (ordinal, table_name))
            continue
        conn.execute(
            """INSERT INTO rtdb_schema_tables(table_name, chn_name, ordinal, fingerprint, indexes_json)
            VALUES (?, ?, ?, ?, NULL)
            ON CONFLICT(table_name) DO UPDATE SET
                chn_name=excluded.chn_name,
                ordinal=excluded.ordinal,
                fingerprint=excluded.fingerprint,
                indexes_json=NULL""",
            (table_name, mapping["head"]["chn_name"], ordinal, fp),
        )
        conn.execute("DELETE FROM rtdb_schema_columns WHERE table_name=?", (table_name,))
        conn.executemany(
            """INSERT INTO rtdb_schema_columns
            (table_name, ordinal, eng_name, chn_name, data_type, primary_key, disp_type, disp_menu, has_default, default_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            [
                (
                    table_name,
                    idx,
                    col["eng_name"],
                    col["chn_name"],
                    col["data_type"],
                    int(col["primary_key"]),
                    col["disp_type"],
                    col["disp_menu"],
                    int("default_value" in col),
                    json.dumps(col["default_value"], ensure_ascii=False, allow_nan=False)
                    if "default_value" in col
                    else None,
                )
                for idx, col in enumerate(mapping["columns"])
            ],
        )
    return tables


def read_rtdb_catalog(db_path: str | Path) -> dict[str, Any]:
    """读取单个 RTDB Native SQLite 数据库的目录元信息（库名、格式、表与主键定义）。"""
    path = Path(db_path)
    if not path.is_file():
        return {"path": str(path), "exists": False, "storage_format": None, "tables": []}
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        db_row = conn.execute(
            "SELECT eng_name, chn_name, storage_format FROM rtdb_schema_database WHERE version=1"
        ).fetchone()
        table_rows = conn.execute(
            "SELECT table_name, chn_name, ordinal, fingerprint FROM rtdb_schema_tables ORDER BY ordinal, table_name"
        ).fetchall()
        col_rows = conn.execute(
            "SELECT table_name, eng_name, chn_name, data_type, primary_key, has_default, default_json "
            "FROM rtdb_schema_columns ORDER BY table_name, ordinal"
        ).fetchall()
        cols_by_table: dict[str, list[dict[str, Any]]] = {}
        for col in col_rows:
            cols_by_table.setdefault(str(col["table_name"]), []).append(
                {
                    "eng_name": col["eng_name"],
                    "chn_name": col["chn_name"],
                    "data_type": col["data_type"],
                    "primary_key": bool(col["primary_key"]),
                    "default_value": json.loads(col["default_json"]) if col["has_default"] and col["default_json"] is not None else None,
                }
            )
        tables: list[dict[str, Any]] = []
        for tbl in table_rows:
            tname = str(tbl["table_name"])
            row_count = int(conn.execute(f"SELECT COUNT(*) FROM {_quote_ident(tname)}").fetchone()[0])
            tcols = cols_by_table.get(tname, [])
            tables.append(
                {
                    "table_name": tname,
                    "chn_name": tbl["chn_name"],
                    "fingerprint": tbl["fingerprint"],
                    "primary_keys": [c["eng_name"] for c in tcols if c["primary_key"]],
                    "columns": tcols,
                    "row_count": row_count,
                }
            )
        return {
            "path": str(path),
            "exists": True,
            "eng_name": db_row["eng_name"] if db_row else path.stem,
            "chn_name": db_row["chn_name"] if db_row else path.stem,
            "storage_format": db_row["storage_format"] if db_row else "native",
            "tables": tables,
        }
    finally:
        conn.close()


def _load_registered_table_meta(conn: sqlite3.Connection, table_name: str) -> tuple[list[str], list[str]]:
    row = conn.execute("SELECT 1 FROM rtdb_schema_tables WHERE table_name=?", (table_name,)).fetchone()
    if not row:
        raise ValueError(f"表 {table_name!r} 未在 RTDB 目录中登记")
    cols = conn.execute(
        "SELECT eng_name, primary_key FROM rtdb_schema_columns WHERE table_name=? ORDER BY ordinal",
        (table_name,),
    ).fetchall()
    col_names = [str(c[0]) for c in cols]
    pk_names = [str(c[0]) for c in cols if int(c[1])]
    return col_names, pk_names


def rtdb_select_rows(
    db_path: str | Path,
    table_name: str,
    *,
    filters: Mapping[str, Any] | None = None,
    columns: Sequence[str] | None = None,
    order_by: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> dict[str, Any]:
    """按 RTDB 目录定义读取指定物理表记录（返回列元信息、总数与行数组）。"""
    path = Path(db_path)
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        col_names, pk_names = _load_registered_table_meta(conn, table_name)
        selected_cols = list(columns) if columns else col_names
        unknown_sel = [c for c in selected_cols if c not in col_names]
        if unknown_sel:
            raise ValueError(f"未知字段：{unknown_sel}")
        clauses: list[str] = []
        params: list[Any] = []
        for k, v in (filters or {}).items():
            if k not in col_names:
                raise ValueError(f"未知过滤字段：{k}")
            if v is None:
                clauses.append(f"{_quote_ident(k)} IS NULL")
            else:
                clauses.append(f"{_quote_ident(k)}=?")
                params.append(v)
        where_sql = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        order_sql = ""
        if order_by:
            raw_ord = str(order_by).strip()
            direction = "DESC" if raw_ord.startswith("-") else "ASC"
            ord_col = raw_ord[1:] if raw_ord.startswith("-") else raw_ord
            if ord_col not in col_names:
                raise ValueError(f"未知排序字段：{ord_col}")
            order_sql = f" ORDER BY {_quote_ident(ord_col)} {direction}"
        safe_limit = min(max(int(limit), 1), 2000)
        safe_offset = max(int(offset), 0)
        total = int(conn.execute(f"SELECT COUNT(*) FROM {_quote_ident(table_name)}{where_sql}", params).fetchone()[0])
        sel_sql = ", ".join(_quote_ident(c) for c in selected_cols)
        rows = conn.execute(
            f"SELECT {sel_sql} FROM {_quote_ident(table_name)}{where_sql}{order_sql} LIMIT ? OFFSET ?",
            (*params, safe_limit, safe_offset),
        ).fetchall()
        return {
            "table_name": table_name,
            "primary_keys": pk_names,
            "columns": selected_cols,
            "total": total,
            "count": len(rows),
            "rows": [dict(r) for r in rows],
        }
    finally:
        conn.close()


def rtdb_upsert_rows(
    db_path: str | Path,
    table_name: str,
    rows: Iterable[Mapping[str, Any]],
) -> int:
    """按 RTDB 主键定义批量写入/更新指定物理表记录（原生 WAL 事务提交）。"""
    row_list = [dict(r) for r in rows]
    if not row_list:
        return 0
    path = Path(db_path)
    conn = sqlite3.connect(path, timeout=30)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        col_names, pk_names = _load_registered_table_meta(conn, table_name)
        allowed = set(col_names)
        written = 0
        with conn:
            for item in row_list:
                unknown = set(item.keys()) - allowed
                if unknown:
                    raise ValueError(f"表 {table_name} 不存在字段：{sorted(unknown)}")
                missing_pk = [pk for pk in pk_names if pk not in item or item[pk] is None]
                if missing_pk:
                    raise ValueError(f"表 {table_name} 缺少主键字段：{missing_pk}")
                keys = [c for c in col_names if c in item]
                non_pk = [c for c in keys if c not in pk_names]
                cols_sql = ", ".join(_quote_ident(c) for c in keys)
                marks_sql = ", ".join("?" for _ in keys)
                pk_sql = ", ".join(_quote_ident(c) for c in pk_names)
                if non_pk:
                    upd_sql = ", ".join(f"{_quote_ident(c)}=excluded.{_quote_ident(c)}" for c in non_pk)
                    sql = (
                        f"INSERT INTO {_quote_ident(table_name)} ({cols_sql}) VALUES ({marks_sql}) "
                        f"ON CONFLICT({pk_sql}) DO UPDATE SET {upd_sql}"
                    )
                else:
                    sql = (
                        f"INSERT INTO {_quote_ident(table_name)} ({cols_sql}) VALUES ({marks_sql}) "
                        f"ON CONFLICT({pk_sql}) DO NOTHING"
                    )
                conn.execute(sql, [item[c] for c in keys])
                written += 1
        return written
    finally:
        conn.close()


def rtdb_delete_rows(
    db_path: str | Path,
    table_name: str,
    keys: Iterable[Mapping[str, Any]],
) -> int:
    """按 RTDB 主键定义批量删除指定物理表记录。"""
    key_list = [dict(k) for k in keys]
    if not key_list:
        return 0
    path = Path(db_path)
    conn = sqlite3.connect(path, timeout=30)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 30000")
    try:
        _, pk_names = _load_registered_table_meta(conn, table_name)
        where_sql = " AND ".join(f"{_quote_ident(pk)}=?" for pk in pk_names)
        deleted = 0
        with conn:
            for item in key_list:
                missing_pk = [pk for pk in pk_names if pk not in item or item[pk] is None]
                if missing_pk:
                    raise ValueError(f"删除表 {table_name} 缺少主键字段：{missing_pk}")
                cur = conn.execute(
                    f"DELETE FROM {_quote_ident(table_name)} WHERE {where_sql}",
                    [item[pk] for pk in pk_names],
                )
                deleted += int(cur.rowcount or 0)
        return deleted
    finally:
        conn.close()
