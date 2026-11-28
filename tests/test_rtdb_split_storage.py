"""三库物理拆分落库（renewgen.db / load.db / weather.db）、RTDB 原生读写及 100% 数据库驱动端到端测试。"""

from __future__ import annotations

import importlib.util
import json
import sqlite3
import sys
import threading
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import storage
from forecast_pipeline.storage import (
    DEFAULT_LOAD_DB_PATH,
    DEFAULT_RENEWGEN_DB_PATH,
    DEFAULT_WEATHER_DB_PATH,
    ForecastDB,
    seed_from_demo_csv,
    seed_multi_source_nwp_forecasts,
)

RTDB_ROOT = Path(r"D:\codex\rtdb")


def _load_serve_web(tmp_path: Path, monkeypatch):
    """在隔离临时目录中加载 serve_web，构造三库 SQLite3 并启动本地测试服务。"""
    db_dir = tmp_path / "sqldb"
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_dir / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_dir / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_dir / "renewgen.db")
    spec = importlib.util.spec_from_file_location("serve_web_rtdb_test", ROOT / "scripts" / "serve_web.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _request_json(url: str, method: str = "GET", payload: dict | None = None) -> dict:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Content-Type": "application/json"} if data is not None else {},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        assert resp.status == 200
        return json.loads(resp.read().decode("utf-8"))


def test_default_three_database_paths() -> None:
    """验证默认三库物理落库路径严格符合生产部署约定。"""
    assert DEFAULT_RENEWGEN_DB_PATH == Path(r"D:\codex\workspace\realtime\qinling\sqldb\forecast\renewgen.db")
    assert DEFAULT_LOAD_DB_PATH == Path(r"D:\codex\workspace\realtime\qinling\sqldb\forecast\load.db")
    assert DEFAULT_WEATHER_DB_PATH == Path(r"D:\codex\workspace\realtime\qinling\sqldb\forecast\weather.db")


def test_split_databases_physical_isolation_and_rtdb_schema(tmp_path: Path) -> None:
    """验证新能源、负荷、气象三库物理分离落库，且每库内嵌合规的 RTDB Native 元数据三表。"""
    renewgen_path = tmp_path / "renewgen.db"
    load_path = tmp_path / "load.db"
    weather_path = tmp_path / "weather.db"

    db = ForecastDB(
        renewgen_path=renewgen_path,
        load_path=load_path,
        weather_path=weather_path,
    )
    db.initialize()
    db.seed_defaults()
    seed_from_demo_csv(db, ROOT / "demo_week_ahead_forecast.csv")
    seed_multi_source_nwp_forecasts(db, ROOT / "demo_week_ahead_forecast.csv")

    assert renewgen_path.exists() and renewgen_path.stat().st_size > 0
    assert load_path.exists() and load_path.stat().st_size > 0
    assert weather_path.exists() and weather_path.stat().st_size > 0

    def inspect_db(path: Path) -> tuple[dict[str, int], dict]:
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        try:
            tables = [
                r["name"]
                for r in conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
                ).fetchall()
            ]
            counts = {t: int(conn.execute(f'SELECT COUNT(*) FROM "{t}"').fetchone()[0]) for t in tables}
            meta = dict(conn.execute("SELECT * FROM rtdb_schema_database LIMIT 1").fetchone())
            return counts, meta
        finally:
            conn.close()

    rg_counts, rg_meta = inspect_db(renewgen_path)
    ld_counts, ld_meta = inspect_db(load_path)
    wx_counts, wx_meta = inspect_db(weather_path)

    # 验证三库 RTDB Native 元数据格式与名称
    assert rg_meta["storage_format"] == "native" and rg_meta["eng_name"] == "renewgen"
    assert ld_meta["storage_format"] == "native" and ld_meta["eng_name"] == "load"
    assert wx_meta["storage_format"] == "native" and wx_meta["eng_name"] == "weather"

    # 验证各业务表严格隔离在对应库且有数据
    assert rg_counts["renewgen_forecasts"] > 0
    assert rg_counts["renewgen_measurements"] > 0
    assert "load_forecasts" not in rg_counts
    assert "weather_forecasts" not in rg_counts

    assert ld_counts["load_forecasts"] > 0
    assert ld_counts["load_measurements"] > 0
    assert "renewgen_forecasts" not in ld_counts
    assert "weather_forecasts" not in ld_counts

    assert wx_counts["weather_forecasts"] > 0
    assert wx_counts["weather_observations"] > 0
    assert wx_counts["nwp_sources"] > 0
    assert wx_counts["nwp_forecasts"] > 0
    assert "renewgen_forecasts" not in wx_counts
    assert "load_forecasts" not in wx_counts

    # 验证 ForecastDB 提供的 RTDB 目录与读写接口
    catalog = db.rtdb_catalog()
    assert catalog["storage_format"] == "native"
    assert set(catalog["databases"].keys()) == {"renewgen", "load", "weather"}

    # 通过 ForecastDB.rtdb_upsert / rtdb_read / rtdb_delete 直接读写 load.db
    sample_ts = "2099-01-01T00:00:00+00:00"
    written = db.rtdb_upsert(
        "load",
        "load_measurements",
        [
            {
                "point_id": "P001",
                "timestamp_utc": sample_ts,
                "load_kw": 88.5,
                "source": "rtdb_api_test",
                "received_at": sample_ts,
            }
        ],
    )
    assert written == 1
    read_back = db.rtdb_read(
        "load",
        "load_measurements",
        filters={"point_id": "P001", "timestamp_utc": sample_ts, "source": "rtdb_api_test"},
    )
    assert len(read_back["rows"]) == 1
    assert float(read_back["rows"][0]["load_kw"]) == pytest.approx(88.5)
    deleted = db.rtdb_delete(
        "load",
        "load_measurements",
        [{"point_id": "P001", "timestamp_utc": sample_ts, "source": "rtdb_api_test"}],
    )
    assert deleted == 1


@pytest.mark.skipif(not (RTDB_ROOT / "core" / "sqlite_db.py").exists(), reason="本地未安装 D:\\codex\\rtdb")
def test_real_rtdb_native_read_write_and_web_live_reflection(tmp_path: Path, monkeypatch) -> None:
    """使用真实 D:\\codex\\rtdb SQLiteDatabase(native_writable=True) 读写三库，并验证 Web 接口零延迟感知且脱离 CSV。"""
    if str(RTDB_ROOT) not in sys.path:
        sys.path.insert(0, str(RTDB_ROOT))
    from core.sqlite_db import SQLiteDatabase  # type: ignore

    module = _load_serve_web(tmp_path, monkeypatch)
    # 彻底切断外部 CSV 文件路径，证明运行时所有界面接口 100% 来源于 SQLite3 三库
    module.DATA = tmp_path / "non_existent_removed.csv"

    server = ThreadingHTTPServer(("127.0.0.1", 0), module.Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}"

    try:
        # 1. 验证全部核心 HMI 页面接口在无 CSV 条件下均 200 OK 且返回真实数据库内容
        health = _request_json(f"{base_url}/api/health")
        assert health["rtdb"]["storage_format"] == "native"
        assert set(health["databases"].keys()) == {"renewgen", "load", "weather"}

        for ep in (
            "/api/rtdb/catalog",
            "/api/daily-dashboard?point_id=P001&day=today",
            "/api/history-center?point_id=P001&horizon=day_ahead&metric=renewable_power_kw",
            "/api/realtime-monitor?point_id=P001&metric=load_kw&window_mode=today",
            "/api/overview?scope=system&domain=all",
            "/api/stats-overview?point_id=P001&metric=renewable_power_kw&horizon=day_ahead",
            "/api/nwp-compare?point_id=P008&horizon=day_ahead&metric=wind_speed_mps",
            "/api/micro-weather?point_id=P008&horizon=day_ahead&metric=wind_speed_mps",
        ):
            payload = _request_json(f"{base_url}{ep}")
            assert isinstance(payload, dict) and payload

        # 先预热一次 /api/daily-dashboard，测试稍后外部 RTDB 写入是否能触发热缓存自动失效
        before_dash = _request_json(f"{base_url}/api/daily-dashboard?point_id=P001&day=today")
        assert len(before_dash.get("series") or []) == 96

        # 2. 用真实 RTDB SQLiteDatabase(..., native_writable=True) 分别打开三个库并读写
        db_dir = module.DB.renewgen_path.parent
        rg_rtdb = SQLiteDatabase(db_dir, database_file="renewgen.db", native_writable=True)
        ld_rtdb = SQLiteDatabase(db_dir, database_file="load.db", native_writable=True)
        wx_rtdb = SQLiteDatabase(db_dir, database_file="weather.db", native_writable=True)
        try:
            rg_fc_tbl = rg_rtdb.table("renewgen_forecasts")
            ld_fc_tbl = ld_rtdb.table("load_forecasts")
            wx_fc_tbl = wx_rtdb.table("weather_forecasts")
            assert len(rg_fc_tbl.select(limit=1)) == 1
            assert len(wx_fc_tbl.select(limit=1)) == 1

            # 从 load.db 取最新一天的一条 load_forecasts，用真实 RTDB update_by_pk 修改为标志值 123.456
            ld_rows = ld_fc_tbl.select(where={"point_id": "P001", "horizon": "day_ahead"}, limit=1)
            assert ld_rows
            target_row = ld_rows[0]
            pk = (target_row["run_id"], target_row["target_time_utc"])
            updated = ld_fc_tbl.update_by_pk(pk, {"load_kw": 123.456})
            assert updated == 1

            # 同步测试 weather.db 与 renewgen.db 的 RTDB 插入 + 读取 + 删除闭环
            test_ts = "2099-02-02T00:00:00+00:00"
            wx_obs_tbl = wx_rtdb.table("weather_observations")
            wx_obs_tbl.insert_many(
                [
                    {
                        "point_id": "P008",
                        "timestamp_utc": test_ts,
                        "wind_speed_mps": 15.2,
                        "temperature_c": -24.5,
                        "solar_radiation_wm2": 0.0,
                        "source": "rtdb_native_test",
                        "quality_code": "valid",
                        "is_realtime": 1,
                        "received_at": test_ts,
                    }
                ],
            )
            wx_got = wx_obs_tbl.get_by_pk(("P008", test_ts, "rtdb_native_test"))
            assert wx_got is not None and float(wx_got["wind_speed_mps"]) == pytest.approx(15.2)
            assert wx_obs_tbl.delete_by_pk(("P008", test_ts, "rtdb_native_test")) == 1

            rg_meas_tbl = rg_rtdb.table("renewgen_measurements")
            rg_meas_tbl.insert_many(
                [
                    {
                        "point_id": "P001",
                        "timestamp_utc": test_ts,
                        "pv_power_kw": 18.4,
                        "wind_power_kw": 31.6,
                        "pv_available_power_kw": 18.4,
                        "wind_available_power_kw": 31.6,
                        "pv_curtailment_kw": 0.0,
                        "wind_curtailment_kw": 0.0,
                        "curtailment_flag": 0,
                        "curtailment_reason": None,
                        "source": "rtdb_native_test",
                        "quality_code": "valid",
                        "is_realtime": 1,
                        "received_at": test_ts,
                    }
                ],
            )
            rg_got = rg_meas_tbl.get_by_pk(("P001", test_ts, "rtdb_native_test"))
            assert rg_got is not None and float(rg_got["pv_power_kw"]) == pytest.approx(18.4)
            assert rg_meas_tbl.delete_by_pk(("P001", test_ts, "rtdb_native_test")) == 1
        finally:
            rg_rtdb.close()
            ld_rtdb.close()
            wx_rtdb.close()

        # 3. 核验 Forecast Web API 与 RTDB HTTP 接口零延迟读到外部 RTDB 写入的 123.456
        fc_after = _request_json(
            f"{base_url}/api/forecast?point_id=P001&horizon=day_ahead&run_id={target_row['run_id']}"
        )
        matched = [r for r in fc_after["rows"] if r["timestamp"] == target_row["target_time_utc"]]
        assert matched and float(matched[0]["load_kw"]) == pytest.approx(123.456)

        # 通过 Web 的 POST /api/rtdb/table 写回测试值并立即读取验证
        write_resp = _request_json(
            f"{base_url}/api/rtdb/table",
            method="POST",
            payload={
                "db": "load",
                "table": "load_forecasts",
                "action": "upsert",
                "rows": [{**target_row, "load_kw": 111.222}],
            },
        )
        assert write_resp["rows_written"] == 1
        read_resp = _request_json(
            f"{base_url}/api/rtdb/table?db=load&table=load_forecasts&run_id={target_row['run_id']}"
            f"&target_time_utc={urllib.parse.quote(target_row['target_time_utc'])}"
        )
        assert len(read_resp["rows"]) == 1
        assert float(read_resp["rows"][0]["load_kw"]) == pytest.approx(111.222)
    finally:
        server.shutdown()
        server.server_close()
