"""验证预测点与 devices.db 模型设备多选关联、SAMP 历史点位绑定及 RTDB 目录一致性。"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import storage  # noqa: E402
from forecast_pipeline.device_catalog import (  # noqa: E402
    DEFAULT_DEVICES_DB_PATH,
    load_model_devices,
    load_samp_points,
)
from forecast_pipeline.storage import ForecastDB  # noqa: E402


def _load_serve_web(tmp_path: Path, monkeypatch):
    """在隔离临时目录加载 serve_web，绝不触碰生产三库。"""
    db_dir = tmp_path / "sqldb"
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_dir / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_dir / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_dir / "renewgen.db")
    spec = importlib.util.spec_from_file_location("serve_web_device_binding_test", ROOT / "scripts" / "serve_web.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_read_only_qinling_devices_db() -> None:
    """只读解析真实 devices.db，验证 15 台新能源设备、4 台负荷设备且绝不写入原库。"""
    if not DEFAULT_DEVICES_DB_PATH.is_file():
        pytest.skip(f"外部模型库不存在: {DEFAULT_DEVICES_DB_PATH}")

    before = DEFAULT_DEVICES_DB_PATH.stat()
    ren = load_model_devices("renewable")
    load = load_model_devices("load")
    after = DEFAULT_DEVICES_DB_PATH.stat()

    assert before.st_mtime_ns == after.st_mtime_ns
    assert before.st_size == after.st_size

    assert ren["status"] == "ok"
    assert len(ren["groups"]) == 2
    assert len(ren["devices"]) == 15
    wind_ids = {d["device_id"] for d in ren["devices"] if d["category"] == "wind"}
    pv_ids = {d["device_id"] for d in ren["devices"] if d["category"] == "pv"}
    assert len(wind_ids) == 11
    assert len(pv_ids) == 4
    assert "ACWindGen:1" in wind_ids
    assert "ACPVGen:1" in pv_ids
    assert "DCPVGen:1" in pv_ids

    assert load["status"] == "ok"
    assert len(load["groups"]) == 3
    assert len(load["devices"]) == 4
    load_ids = {d["device_id"] for d in load["devices"]}
    assert {"ACLoad:1", "ACLoad:2", "DCLoad:1", "HydroLoad:1"} == load_ids


def test_load_samp_points_custom_db(tmp_path: Path) -> None:
    """验证只读读取 SAMP 定义库中的历史数据采样点位。"""
    samp_db = tmp_path / "samp_define.db"
    conn = sqlite3.connect(samp_db)
    try:
        conn.execute(
            """CREATE TABLE samp_define (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                samp_name TEXT NOT NULL UNIQUE,
                source_database TEXT NOT NULL,
                source_table TEXT NOT NULL,
                target_dir TEXT NOT NULL,
                target_name TEXT NOT NULL,
                field_name TEXT NOT NULL,
                samp_time INTEGER DEFAULT 60,
                enabled INTEGER DEFAULT 1
            )"""
        )
        conn.execute(
            """INSERT INTO samp_define
               (samp_name, source_database, source_table, target_dir, target_name, field_name, samp_time, enabled)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
            ("samp_wx_main", "weather.db", "weather_observations", "/hist", "wx_main", "wind_speed_mps", 900, 1),
        )
        conn.commit()
    finally:
        conn.close()

    res = load_samp_points(samp_db)
    assert res["status"] == "ok"
    assert len(res["points"]) == 1
    assert res["points"][0]["samp_point_id"] == "samp_wx_main"
    assert res["points"][0]["field_name"] == "wind_speed_mps"


def test_store_device_binding_samp_and_rtdb_schema_compat(tmp_path: Path) -> None:
    """验证三库读写多设备关联与 SAMP 点位、保留未传字段及 RTDB Native 无 SchemaError。"""
    db = ForecastDB(
        renewgen_path=tmp_path / "renewgen.db",
        load_path=tmp_path / "load.db",
        weather_path=tmp_path / "weather.db",
    )
    db.initialize()
    db.seed_defaults()

    pts = {p["id"]: p for p in db.list_points()}
    assert len(pts) >= 9
    # 气象、新能源、负荷全部预测点均须具备 SAMP 历史点位
    for pid, pt in pts.items():
        assert pt["samp_point_id"], f"{pid} 缺少 samp_point_id"

    # 新能源点位关联多台风电+光伏设备
    db.upsert_point({
        "id": "P002",
        "name": "恩克斯堡北坡风光组合",
        "type": "新能源预测点位",
        "domain": "renewable",
        "scope_level": "group",
        "weather_point_id": "P009",
        "samp_point_id": "samp_renewgen_north_combo",
        "device_ids": ["ACWindGen:1", "ACWindGen:2", "DCPVGen:1"],
        "pv": 50.0,
        "wind": 20.2,
        "load_capacity_kw": 0.0,
        "enabled": True,
    })
    updated = {p["id"]: p for p in db.list_points()}["P002"]
    assert updated["device_ids"] == ["ACWindGen:1", "ACWindGen:2", "DCPVGen:1"]
    assert updated["samp_point_id"] == "samp_renewgen_north_combo"

    # 普通弹窗编辑不显式传 device_ids 时，保留已有设备关联
    db.upsert_point({
        "id": "P002",
        "name": "恩克斯堡北坡风光组合-改名",
        "type": "新能源预测点位",
        "domain": "renewable",
        "scope_level": "group",
        "weather_point_id": "P009",
        "samp_point_id": "samp_renewgen_north_combo",
        "pv": 50.0,
        "wind": 20.2,
        "load_capacity_kw": 0.0,
        "enabled": True,
    })
    kept = {p["id"]: p for p in db.list_points()}["P002"]
    assert kept["name"] == "恩克斯堡北坡风光组合-改名"
    assert kept["device_ids"] == ["ACWindGen:1", "ACWindGen:2", "DCPVGen:1"]

    # 校验真实 D:\codex\rtdb 打开 renewgen.db 时无 SchemaError 且可直接读到新增两列
    rtdb_root = Path(r"D:\codex\rtdb")
    if rtdb_root.is_dir():
        if str(rtdb_root) not in sys.path:
            sys.path.insert(0, str(rtdb_root))
        from core.sqlite_db import SQLiteDatabase  # type: ignore

        rtdb = SQLiteDatabase(db.renewgen_path.parent, database_file="renewgen.db", native_writable=True)
        try:
            tbl = rtdb.table("forecast_points")
            rows = tbl.select(where={"point_id": "P002"})
            assert len(rows) == 1
            assert rows[0]["samp_point_id"] == "samp_renewgen_north_combo"
            assert json.loads(rows[0]["device_ids_json"]) == ["ACWindGen:1", "ACWindGen:2", "DCPVGen:1"]
        finally:
            rtdb.close()


def test_web_api_model_devices_samp_and_point_binding(tmp_path: Path, monkeypatch) -> None:
    """验证 /api/model-devices、/api/samp-points 与 POST /api/points 端到端读写。"""
    mod = _load_serve_web(tmp_path, monkeypatch)
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        def _get(path: str) -> dict:
            with urlopen(f"http://127.0.0.1:{port}{path}", timeout=5) as resp:
                assert resp.status == 200
                return json.loads(resp.read().decode("utf-8"))

        def _post(path: str, payload: dict) -> dict:
            req = Request(
                f"http://127.0.0.1:{port}{path}",
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(req, timeout=5) as resp:
                assert resp.status == 200
                return json.loads(resp.read().decode("utf-8"))

        ren_api = _get("/api/model-devices?domain=renewable")
        load_api = _get("/api/model-devices?domain=load")
        samp_api = _get("/api/samp-points")
        assert "groups" in ren_api and "devices" in ren_api
        assert "groups" in load_api and "devices" in load_api
        assert "points" in samp_api

        _post("/api/points", {
            "id": "P099",
            "name": "测试负荷多设备点",
            "type": "负荷预测点位",
            "domain": "load",
            "scope_level": "group",
            "weather_point_id": "P008",
            "samp_point_id": "samp_load_p099",
            "device_ids": ["ACLoad:1", "DCLoad:1", "HydroLoad:1"],
            "load_capacity_kw": 171.5,
            "enabled": True,
            "create_only": True,
        })
        pts_after = {p["id"]: p for p in _get("/api/points")["points"]}
        assert "P099" in pts_after
        assert pts_after["P099"]["device_ids"] == ["ACLoad:1", "DCLoad:1", "HydroLoad:1"]
        assert pts_after["P099"]["samp_point_id"] == "samp_load_p099"

        # 重复新增全网已存在点号（含大小写变体）必须返回 409 Conflict 拒绝
        from urllib.error import HTTPError

        try:
            _post("/api/points", {
                "id": "p099",
                "name": "非法重复点号",
                "domain": "weather",
                "samp_point_id": "samp_wx_dup",
                "create_only": True,
            })
            raise AssertionError("重复点号新增应当返回 409 Conflict")
        except HTTPError as err:
            assert err.code == 409

        # 编辑模式更新除点号外的全部字段（名称、SAMP、经纬度等）
        _post("/api/points", {
            "id": "P099",
            "name": "测试负荷点-已改名",
            "domain": "load",
            "scope_level": "unit",
            "weather_point_id": "P009",
            "samp_point_id": "samp_load_p099_v2",
            "lat": -74.9351,
            "lon": 163.7199,
            "load_capacity_kw": 188.0,
            "enabled": False,
            "update_only": True,
        })
        edited = {p["id"]: p for p in _get("/api/points")["points"]}["P099"]
        assert edited["name"] == "测试负荷点-已改名"
        assert edited["scope_level"] == "unit"
        assert edited["samp_point_id"] == "samp_load_p099_v2"
        assert abs(float(edited["lat"]) - (-74.9351)) < 1e-6
        assert edited["enabled"] is False
    finally:
        server.shutdown()
        server.server_close()
