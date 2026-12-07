from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parents[1] / "src"))

from forecast_pipeline.storage import ForecastDB


def test_forecast_database_schema_and_roundtrip(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    assert db.list_points()[0]["id"] == "P001"
    db.create_run("TEST-1", "P001", "combined", "day_ahead")
    rows = [{
        "timestamp": "2026-01-01T00:00:00Z",
        "wind_speed_mps": 4.2,
        "temperature_c": 12.5,
        "solar_radiation_wm2": 0,
        "pv_power_kw": 0,
        "wind_power_kw": 8.0,
        "load_kw": 51.0,
    }]
    assert db.save_forecast_rows("TEST-1", "P001", "day_ahead", rows) == 1
    result = db.get_forecast_rows("P001", "day_ahead", 4)
    assert result[0]["wind_speed_mps"] == 4.2
    assert result[0]["load_kw"] == 51.0
    assert db.health()["tables"]["energy_forecasts"] == 1


def test_measurement_queries_apply_sql_time_bounds(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    db.save_weather_observations([
        {"point_id": "P001", "timestamp_utc": "2026-01-01T00:00:00Z", "wind_speed_mps": 1.0, "source": "local"},
        {"point_id": "P001", "timestamp_utc": "2026-01-01T00:15:00Z", "wind_speed_mps": 2.0, "source": "local"},
    ])
    db.save_energy_measurements([
        {"point_id": "P001", "timestamp_utc": "2026-01-01T00:00:00Z", "pv_power_kw": 1.0, "source": "local"},
        {"point_id": "P001", "timestamp_utc": "2026-01-01T00:15:00Z", "pv_power_kw": 2.0, "source": "local"},
    ])
    weather = db.list_weather_observations("P001", 20, "2026-01-01T00:15:00Z", "2026-01-01T00:15:00Z")
    energy = db.list_energy_measurements("P001", 20, "2026-01-01T00:15:00Z", "2026-01-01T00:15:00Z")
    assert [row["wind_speed_mps"] for row in weather] == [2.0]
    assert [row["pv_power_kw"] for row in energy] == [2.0]


def test_model_schedule_and_evaluation_roundtrip(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    db.register_model({
        "model_id": "MDL-1",
        "model_name": "Ridge",
        "model_type": "ridge15min",
        "target_kind": "combined",
        "horizon": "day_ahead",
        "point_id": "P001",
        "version": "v1",
        "metrics": {"load_kw": {"mae": 1.2}},
    })
    db.create_training_run("TRN-1", "P001", "combined", "day_ahead", "offline", 672)
    db.finish_training_run("TRN-1", "success", "MDL-1", 100, {"load_kw": {"mae": 1.2}})
    db.create_run("TEST-1", "P001", "combined", "day_ahead")
    db.upsert_schedule({"schedule_id": "SCH-1", "name": "日前", "point_ids": ["P001"], "forecast_kind": "combined", "horizon": "day_ahead", "cadence_minutes": 1440, "next_run_at": "2026-01-01T00:00:00Z"})
    db.save_evaluation({"evaluation_id": "EVA-1", "run_id": "TEST-1", "point_id": "P001", "forecast_kind": "combined", "horizon": "day_ahead", "sample_count": 0, "status": "pending"})
    db.save_evaluation({"evaluation_id": "EVA-1", "run_id": "TEST-1", "point_id": "P001", "forecast_kind": "combined", "horizon": "day_ahead", "sample_count": 4, "status": "success", "mae": 1.0})
    assert db.list_models()[0]["model_id"] == "MDL-1"
    assert db.list_training_runs()[0]["status"] == "success"
    assert db.list_schedules()[0]["schedule_id"] == "SCH-1"
    assert db.list_evaluations()[0]["status"] == "success"


def test_hour_weather_and_nwp_cache_roundtrip(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    db.create_run("HOUR-1", "P001", "weather", "hour_ahead")
    rows = [{
        "source_id": "openmeteo-icon",
        "point_id": "P001",
        "issued_at_utc": "2026-01-01T00:00:00Z",
        "target_time_utc": "2026-01-01T01:00:00Z",
        "horizon": "hour_ahead",
        "wind_speed_mps": 4.0,
        "temperature_c": 15.0,
        "solar_radiation_wm2": 120.0,
    }]
    assert db.save_nwp_forecasts(rows) == 1
    assert db.list_nwp_forecasts("P001", "hour_ahead")[0]["wind_speed_mps"] == 4.0
    assert db.save_forecast_rows("HOUR-1", "P001", "hour_ahead", [{
        "timestamp": "2026-01-01T01:00:00Z",
        "wind_speed_mps": 4.0,
        "temperature_c": 15.0,
        "solar_radiation_wm2": 120.0,
    }], kind="weather") == 1


def test_object_scope_and_curtailment_roundtrip(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    objects = db.list_objects()
    assert any(item["object_id"] == "OBJ-GRID" and item["object_type"] == "grid" for item in objects)
    assert db.save_energy_measurements([{
        "point_id": "P001",
        "timestamp_utc": "2026-01-01T00:00:00Z",
        "pv_power_kw": 50.0,
        "pv_available_power_kw": 80.0,
        "wind_power_kw": 10.0,
        "wind_available_power_kw": 10.0,
        "load_kw": 20.0,
        "curtailment_flag": 1,
        "curtailment_reason": "调度限发",
    }]) == 1
    measurement = db.list_energy_measurements("P001")[0]
    assert measurement["curtailment_flag"] == 1
    assert measurement["pv_curtailment_kw"] == 30.0
    assert measurement["curtailment_reason"] == "调度限发"
    assert db.save_energy_measurements([{
        "point_id": "P001",
        "timestamp_utc": "2026-01-01T00:15:00Z",
        "pv_power_kw": 50.0,
        "pv_available_power_kw": 80.0,
        "wind_power_kw": 10.0,
        "wind_available_power_kw": 10.0,
        "load_kw": 20.0,
        # A power difference alone is retained as raw telemetry, not a
        # confirmed curtailment event.
        "pv_curtailment_kw": 30.0,
    }]) == 1
    unconfirmed = [item for item in db.list_energy_measurements("P001") if item["timestamp_utc"].endswith("00:15:00Z")][0]
    assert unconfirmed["curtailment_flag"] == 0
    assert unconfirmed["pv_curtailment_kw"] == 30.0
    db.create_run("OBJ-RUN", "P001", "energy", "hour_ahead", object_id="OBJ-GRID")
    db.save_forecast_rows("OBJ-RUN", "P001", "hour_ahead", [{
        "timestamp": "2026-01-01T01:00:00Z",
        "pv_power_kw": 80.0,
        "wind_power_kw": 10.0,
        "load_kw": 20.0,
    }], kind="energy")
    assert db.list_runs(1)[0]["object_id"] == "OBJ-GRID"
    assert db.get_forecast_rows("P001", "hour_ahead", 4, object_id="OBJ-GRID")[0]["pv_power_kw"] == 80.0


def test_model_records_keep_object_scope(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    db.register_model({
        "model_id": "MDL-OBJECT",
        "model_name": "混合特征 Ridge",
        "model_type": "hybrid_ridge15min",
        "target_kind": "energy",
        "horizon": "hour_ahead",
        "point_id": "P002",
        "object_id": "OBJ-WIND-P002-U01",
        "version": "v-object",
        "metrics": {"wind_power_kw": {"mae": 0.5}},
    })
    db.create_training_run("TRN-OBJECT", "P002", "energy", "hour_ahead", "offline", 64, object_id="OBJ-WIND-P002-U01")
    db.save_model_update({"update_id": "UPD-OBJECT", "model_id": "MDL-OBJECT", "point_id": "P002", "object_id": "OBJ-WIND-P002-U01", "horizon": "hour_ahead", "window_size": 64})
    assert db.list_models(object_id="OBJ-WIND-P002-U01")[0]["object_id"] == "OBJ-WIND-P002-U01"
    assert db.list_training_runs()[0]["object_id"] == "OBJ-WIND-P002-U01"
    assert db.list_model_updates()[0]["object_id"] == "OBJ-WIND-P002-U01"


def test_run_filters_keep_horizon_and_object_scope(tmp_path):
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    db.create_run("RUN-HOUR", "P002", "energy", "hour_ahead", object_id="OBJ-WIND-P002-U01")
    db.create_run("RUN-DAY", "P002", "energy", "day_ahead", object_id="OBJ-WIND-P002")
    assert [row["run_id"] for row in db.list_runs(horizon="hour_ahead")] == ["RUN-HOUR"]
    assert [row["run_id"] for row in db.list_runs(object_id="OBJ-WIND-P002")] == ["RUN-DAY"]
def test_exact_run_and_weather_kind_do_not_use_another_object(tmp_path):
    db = ForecastDB(tmp_path / 'forecast.db')
    db.initialize()
    db.seed_defaults()
    for name, kind, object_id, value in [('OLD', 'weather', 'OBJ-GRID', 1), ('NEW', 'energy', 'OBJ-PV-P001-U01', 99)]:
        db.create_run(name, 'P001', kind, 'week_ahead', object_id=object_id)
        db.save_forecast_rows(name, 'P001', 'week_ahead', [{'timestamp': '2026-01-01T00:00:00Z', 'wind_speed_mps': value, 'pv_power_kw': value}], kind=kind)
    assert db.get_forecast_rows('P001', 'week_ahead', 672, kind='weather')[0]['wind_speed_mps'] == 1
    assert db.get_forecast_rows('P001', 'week_ahead', 672, run_id='OLD')[0]['wind_speed_mps'] == 1
    assert db.get_forecast_rows('P001', 'week_ahead', 672, run_id='OLD', object_id='OBJ-PV-P001-U01') == []


def test_write_transactions_use_begin_immediate_and_retry_on_sqlite_busy(tmp_path):
    """验证写事务显式使用 BEGIN IMMEDIATE，并在瞬时 SQLITE_BUSY / 跨进程写锁竞争下自动退避重试不丢行。"""
    import sqlite3
    import threading
    import time
    from forecast_pipeline import storage as storage_mod

    # 1. 验证重试辅助函数：瞬时 locked 自动重试成功，非锁错误立即透传
    attempts = [0]

    def _flaky():
        attempts[0] += 1
        if attempts[0] < 3:
            raise sqlite3.OperationalError("database is locked")
        return "ok"

    assert storage_mod._run_sqlite_write_with_retry(_flaky, max_attempts=5, base_delay=0.005) == "ok"
    assert attempts[0] == 3

    non_busy = [0]

    def _non_busy_err():
        non_busy[0] += 1
        raise sqlite3.OperationalError("no such table: missing_table")

    try:
        storage_mod._run_sqlite_write_with_retry(_non_busy_err, max_attempts=5, base_delay=0.005)
        assert False, "非锁错误不应被吞掉"
    except sqlite3.OperationalError:
        pass
    assert non_busy[0] == 1

    # 2. 验证 connection(write=True) 立即持有 RESERVED 写锁（BEGIN IMMEDIATE），阻断同库并发写直到提交
    db = ForecastDB(tmp_path / "forecast.db")
    db.initialize()
    db.seed_defaults()
    try:
        with db.connection(write=True) as conn:
            assert conn.in_transaction is True
            probe = sqlite3.connect(db.renewgen_path, timeout=0.01)
            try:
                probe.execute("PRAGMA busy_timeout = 10")
                locked_seen = False
                try:
                    probe.execute("BEGIN IMMEDIATE")
                except sqlite3.OperationalError as exc:
                    locked_seen = "locked" in str(exc).lower() or "busy" in str(exc).lower()
                assert locked_seen, "connection(write=True) 应立即持有 BEGIN IMMEDIATE 写锁"
            finally:
                probe.close()

        # 3. 验证另一连接短时持有写锁时，传入单次消耗生成器的写入方法通过重试完整落库且不丢行
        lock_ready = threading.Event()

        def _hold_brief_lock():
            con = sqlite3.connect(db.load_path, timeout=5)
            try:
                con.execute("BEGIN IMMEDIATE")
                lock_ready.set()
                time.sleep(0.12)
                con.rollback()
            finally:
                con.close()

        t = threading.Thread(target=_hold_brief_lock, daemon=True)
        t.start()
        assert lock_ready.wait(timeout=2.0)

        gen_rows = (
            {
                "point_id": "P001",
                "timestamp_utc": f"2026-01-02T00:{15 * i:02d}:00Z",
                "pv_power_kw": 10.0 + i,
                "wind_power_kw": 20.0 + i,
                "load_kw": 30.0 + i,
                "source": "local",
            }
            for i in range(3)
        )
        written = db.save_energy_measurements(gen_rows)
        t.join(timeout=2.0)
        assert written == 3
        fetched = db.list_energy_measurements("P001", limit=10)
        assert len(fetched) == 3
    finally:
        db.close()
