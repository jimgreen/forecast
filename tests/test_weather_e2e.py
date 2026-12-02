"""气象预测全链路端到端回归测试：定义 → 训练（无泄露）→ 预测（周前/日前/日内非死直线）→ 评价 → 调度域隔离。"""

from __future__ import annotations

import importlib.util
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import storage  # noqa: E402
from forecast_pipeline.analytics import metric_values  # noqa: E402


def _load_isolated_serve_web(tmp_path: Path, monkeypatch):
    """在完全隔离的临时目录实例化 serve_web，不触碰生产数据库。"""
    db_dir = tmp_path / "sqldb"
    model_dir = tmp_path / "models"
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_dir / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_dir / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
    spec = importlib.util.spec_from_file_location("serve_web_weather_e2e", ROOT / "scripts" / "serve_web.py")
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _seed_polar_weather_nwp(mod, point_id: str, start_utc: datetime, steps: int = 800) -> None:
    """注入连续多变的极地气象 NWP 序列（覆盖过去历史与未来 7 天，避免外网依赖）。"""
    rows = []
    issued = datetime.now(timezone.utc).isoformat()
    for i in range(steps):
        ts = start_utc + timedelta(minutes=15 * i)
        hour = ts.hour + ts.minute / 60.0
        day_phase = 2.0 * np.pi * hour / 24.0
        synoptic = np.sin(2.0 * np.pi * i / 320.0)
        ws = float(max(0.8, 7.5 + 3.2 * np.sin(day_phase + 0.4) + 2.4 * synoptic))
        temp = float(-8.5 + 3.0 * np.sin(day_phase - 1.1) + 1.8 * np.cos(2.0 * np.pi * i / 480.0))
        sr = float(max(0.0, 420.0 * np.sin(day_phase - np.pi / 4.0)))
        for sid, d_ws, d_tp, d_sr in (
            ("openmeteo-icon", 0.0, 0.0, 0.0),
            ("noaa-gfs", 0.35, -0.4, -18.0),
        ):
            rows.append({
                "source_id": sid,
                "point_id": point_id,
                "issued_at_utc": issued,
                "target_time_utc": ts.isoformat(),
                "horizon": "week_ahead",
                "wind_speed_mps": max(0.0, ws + d_ws),
                "temperature_c": temp + d_tp,
                "solar_radiation_wm2": max(0.0, sr + d_sr),
                "quality_score": 0.95,
            })
    mod.DB.save_nwp_forecasts(rows)


def test_weather_metric_values_uses_physical_tolerances() -> None:
    """验证气象三要素采用合理的物理容差（如弱光/夜间辐射误差 15 W/m² 不应误判 0% 合格率）。"""
    idx = pd.date_range("2026-12-01T00:00:00Z", periods=16, freq="15min")
    actual_sr = pd.Series([0.0] * 16, index=idx)
    pred_sr = pd.Series([15.0] * 16, index=idx)
    m_sr = metric_values(actual_sr, pred_sr, target="solar_radiation_wm2")
    assert m_sr["mae"] == 15.0
    assert m_sr["pass_rate"] == 100.0

    actual_t = pd.Series([-10.0] * 16, index=idx)
    pred_t = pd.Series([-8.8] * 16, index=idx)
    m_t = metric_values(actual_t, pred_t, target="temperature_c")
    assert m_t["pass_rate"] == 100.0


def test_weather_full_lifecycle_week_day_intraday_e2e(tmp_path: Path, monkeypatch) -> None:
    """端到端实测气象：点位定义 → 无泄露三尺度训练 → 实时锚点非平坦三尺度预测 → 实测评价 → 调度域隔离。"""
    mod = _load_isolated_serve_web(tmp_path, monkeypatch)

    # 禁用外部网络请求，确保纯离线确定性测试
    monkeypatch.setattr(
        mod.MultiSourceNWPProvider,
        "fetch_multi",
        lambda self, mode, start, end: (pd.DataFrame(), {}, {"offline": "mocked"}),
    )

    # 1. 定义：核查默认气象站点与新增自定义气象站点
    mod.DB.upsert_point({
        "id": "P088",
        "name": "秦岭南脊自动气象站",
        "domain": "weather",
        "scope_level": "grid",
        "lat": -74.938,
        "lon": 163.719,
        "samp_point_id": "samp_weather_p088",
        "enabled": True,
    })
    assert mod.point_record("P088")["domain"] == "weather"

    # 注入覆盖「过去 5 天 ~ 未来 8 天」的极地多变 NWP 缓存，同时保留 2025-04 旧观测以验证跨年断层与锚点修复
    now_bucket = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    now_bucket -= timedelta(minutes=now_bucket.minute % 15)
    _seed_polar_weather_nwp(mod, "P008", now_bucket - timedelta(days=5), steps=13 * 96)

    # 2. 训练：P008 在周前/日前/日内三尺度完成离线训练 + 策略差异校验 + 滚动更新
    trained_ids: dict[str, str] = {}
    for horizon in ("week_ahead", "day_ahead", "ultrashort"):
        res_hr = mod.train_model("P008", "weather", horizon, "offline", window_size=480, strategy="hybrid_ridge")
        res_nl = mod.train_model("P008", "weather", horizon, "offline", window_size=480, strategy="nonlinear_boost")
        assert res_hr["status"] == "success"
        assert res_nl["status"] == "success"
        assert Path(str(res_hr["artifact_path"])).is_file()
        assert res_hr["metrics"]["data_quality"].get("leakage_guarded") is True
        # 验证 nonlinear_boost 气象物理后处理真实生效，指标不再与 hybrid_ridge 逐位相同
        assert (
            res_hr["metrics"]["wind_speed_mps"]["mae"] != res_nl["metrics"]["wind_speed_mps"]["mae"]
            or res_hr["metrics"]["temperature_c"]["mae"] != res_nl["metrics"]["temperature_c"]["mae"]
        ), f"{horizon} 气象 nonlinear_boost 不应与 hybrid_ridge 完全相同"
        trained_ids[horizon] = str(res_hr["model_id"])

    upd = mod.train_model("P008", "weather", "ultrashort", "rolling", window_size=288, strategy="hybrid_ridge")
    assert upd["status"] == "success"

    # 3. 预测：分别执行周前(672) / 日前(96) / 日内(16)，验证加载磁盘权重 + 当日实时锚点 + 非死直线波动
    run_ids: dict[str, str] = {}
    for horizon, expected_rows in (("week_ahead", 672), ("day_ahead", 96), ("ultrashort", 16)):
        rid = mod.new_id("FC")
        mid = trained_ids[horizon]
        mod.DB.create_run(rid, "P008", "weather", horizon, "manual", object_id="P008", model_id=mid)
        res = mod.execute_run(rid, "P008", "weather", horizon, model_id=mid)
        assert res["status"] == "success"
        assert res["rows_written"] == expected_rows
        assert res["model_source"] == "artifact_file"
        rows = mod.DB.get_forecast_rows("P008", horizon, expected_rows + 10, run_id=rid, kind="weather")
        assert len(rows) == expected_rows

        first_ts = pd.Timestamp(rows[0]["timestamp"]).tz_convert("UTC")
        assert abs((first_ts - pd.Timestamp(now_bucket)).total_seconds()) <= 3600, (
            f"{horizon} 气象起报时间应紧贴当前实时时刻，实际为 {first_ts}"
        )
        ws = np.array([float(r["wind_speed_mps"]) for r in rows])
        tp = np.array([float(r["temperature_c"]) for r in rows])
        sr = np.array([float(r["solar_radiation_wm2"]) for r in rows])
        assert float(np.std(ws)) > 0.05, f"{horizon} 风速预测退化为死直线: {ws[:5]}"
        assert float(np.std(tp)) > 0.05, f"{horizon} 气温预测退化为死直线: {tp[:5]}"
        if horizon in ("day_ahead", "week_ahead"):
            assert float(np.max(sr)) > 50.0, f"{horizon} 太阳辐射不应全零"
        run_ids[horizon] = rid

    # 4. 评价：多模型横向对比（含三要素散点） + 实测到位后 evaluate_run 转 success
    for horizon in ("week_ahead", "day_ahead", "ultrashort"):
        cmp = mod.compare_and_ensemble_models("P008", horizon, domain="weather")
        assert cmp["has_data"] is True
        assert set(cmp["targets"]) == {"wind_speed_mps", "temperature_c", "solar_radiation_wm2"}
        assert set(cmp["validation_scatter_by_target"].keys()) == {"wind_speed_mps", "temperature_c", "solar_radiation_wm2"}
        assert abs(sum(cmp["weights"].values()) - 1.0) < 0.02

    # 为 ultrashort 补写对齐实测，验证 evaluate_run 准确计算三要素误差并转 success
    u_rows = mod.DB.get_forecast_rows("P008", "ultrashort", 20, run_id=run_ids["ultrashort"], kind="weather")
    mod.DB.save_weather_observations([
        {
            "point_id": "P008",
            "timestamp_utc": r["timestamp"],
            "wind_speed_mps": float(r["wind_speed_mps"]) + 0.6,
            "temperature_c": float(r["temperature_c"]) - 0.5,
            "solar_radiation_wm2": max(0.0, float(r["solar_radiation_wm2"]) + 12.0),
            "source": "polar_aws_station",
            "quality_code": "valid",
        }
        for r in u_rows
    ])
    ev = mod.evaluate_run(run_ids["ultrashort"])
    assert ev["status"] == "success"
    assert ev["sample_count"] == 48
    assert ev["metrics"]["wind_speed_mps"]["pass_rate"] == 100.0
    assert ev["metrics"]["temperature_c"]["pass_rate"] == 100.0
    assert ev["metrics"]["solar_radiation_wm2"]["pass_rate"] == 100.0

    # 5. 默认定时任务与域隔离守卫：独立 SCH-WEATHER-* 存在，且纯气象站永不串域
    schedules = {s["schedule_id"]: s for s in mod.DB.list_schedules()}
    for sid in ("SCH-WEATHER-WEEK-AHEAD", "SCH-WEATHER-DAY-AHEAD", "SCH-WEATHER-ULTRASHORT"):
        assert sid in schedules
        assert schedules[sid]["forecast_kind"] == "weather"
        assert "P008" in schedules[sid]["point_ids"]
    for sid in ("SCH-DEFAULT-WEEK-AHEAD", "SCH-DEFAULT-DAY-AHEAD", "SCH-DEFAULT-ULTRASHORT"):
        assert "P008" not in schedules[sid]["point_ids"]
        assert "P009" not in schedules[sid]["point_ids"]

    # 即使人为构造一条带 combined 的旧计划，run_schedule 也必须自动校正 P008 为 weather
    fake_sch = {
        "schedule_id": "SCH-WEATHER-ULTRASHORT",
        "point_ids": ["P008"],
        "object_ids": [],
        "forecast_kind": "combined",
        "horizon": "ultrashort",
        "cadence_minutes": 15,
    }
    sch_rids = mod.run_schedule(fake_sch)
    assert len(sch_rids) == 1
    with mod.DB.connection() as conn:
        run_row = conn.execute("SELECT forecast_kind FROM forecast_runs WHERE run_id=?", (sch_rids[0],)).fetchone()
        assert run_row["forecast_kind"] == "weather"


def test_local_micro_weather_calibration_optional_toggle(tmp_path: Path, monkeypatch) -> None:
    """验证本地微气象历史校准开关可选：开启时向本地实测偏差订正，关闭时完全跳过本地观测走纯 NWP 基准。"""
    mod = _load_isolated_serve_web(tmp_path, monkeypatch)
    monkeypatch.setattr(
        mod.MultiSourceNWPProvider,
        "fetch_multi",
        lambda self, mode, start, end: (pd.DataFrame(), {}, {"offline": "mocked"}),
    )

    now_bucket = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    now_bucket -= timedelta(minutes=now_bucket.minute % 15)
    start_ts = now_bucket - timedelta(days=3)
    _seed_polar_weather_nwp(mod, "P008", start_ts, steps=6 * 96)

    # 注入近 3 天带明显物理系统偏差（风速 +3.0 m/s、气温 -2.5 °C）的本地微气象历史观测
    nwp_df = mod._load_point_nwp_frame("P008", limit=2000)
    recent_nwp = nwp_df[nwp_df["timestamp"] <= pd.Timestamp(now_bucket)].tail(288)
    assert len(recent_nwp) >= 96
    mod.DB.save_weather_observations([
        {
            "point_id": "P008",
            "timestamp_utc": pd.Timestamp(r["timestamp"]).isoformat(),
            "wind_speed_mps": float(r["wind_speed_mps"]) + 3.0,
            "temperature_c": float(r["temperature_c"]) - 2.5,
            "solar_radiation_wm2": float(r["solar_radiation_wm2"]),
            "source": "polar_aws_station",
            "quality_code": "valid",
            "is_realtime": True,
        }
        for _, r in recent_nwp.iterrows()
    ])

    # 1. 显式启用本地微气象校准：训练 + 预测
    tr_on = mod.train_model("P008", "weather", "day_ahead", "offline", window_size=288, strategy="hybrid_ridge", use_local_weather=True)
    assert tr_on["metrics"]["data_quality"]["local_weather_calibration_used"] is True
    assert tr_on["metrics"]["data_quality"]["weather_fusion"]["fusion_mode"] == "public_nwp_plus_local_micro_weather"
    assert tr_on["metrics"]["data_quality"]["weather_fusion"]["overlap_count"] >= 96

    rid_on = mod.new_id("FC")
    mod.DB.create_run(rid_on, "P008", "weather", "day_ahead", "manual", object_id="P008")
    res_on = mod.execute_run(rid_on, "P008", "weather", "day_ahead", use_local_weather=True)
    assert res_on["local_weather_calibration_used"] is True
    rows_on = mod.DB.get_forecast_rows("P008", "day_ahead", 100, run_id=rid_on, kind="weather")

    # 2. 显式关闭本地微气象校准：即使库内有本地实测，也必须完全走纯 NWP 基准
    tr_off = mod.train_model("P008", "weather", "day_ahead", "offline", window_size=288, strategy="hybrid_ridge", use_local_weather=False)
    assert tr_off["metrics"]["data_quality"]["local_weather_calibration_used"] is False
    assert tr_off["metrics"]["data_quality"]["weather_fusion"]["fusion_mode"] == "nwp_only"
    assert tr_off["metrics"]["data_quality"]["weather_fusion"]["local_obs_count"] == 0

    rid_off = mod.new_id("FC")
    mod.DB.create_run(rid_off, "P008", "weather", "day_ahead", "manual", object_id="P008")
    res_off = mod.execute_run(rid_off, "P008", "weather", "day_ahead", use_local_weather=False)
    assert res_off["local_weather_calibration_used"] is False
    rows_off = mod.DB.get_forecast_rows("P008", "day_ahead", 100, run_id=rid_off, kind="weather")

    # 3. 量化校验：启用校准的风速均值明显高于纯 NWP（靠近 +3.0 m/s 订正），气温明显低于纯 NWP（靠近 -2.5 °C 订正）
    ws_on = float(np.mean([float(r["wind_speed_mps"]) for r in rows_on]))
    ws_off = float(np.mean([float(r["wind_speed_mps"]) for r in rows_off]))
    tp_on = float(np.mean([float(r["temperature_c"]) for r in rows_on]))
    tp_off = float(np.mean([float(r["temperature_c"]) for r in rows_off]))
    assert ws_on - ws_off > 1.5, f"启用微气象校准后风速应显著上修: on={ws_on:.2f}, off={ws_off:.2f}"
    assert tp_off - tp_on > 1.0, f"启用微气象校准后气温应显著下修: on={tp_on:.2f}, off={tp_off:.2f}"

    # 4. 验证全局设置 localWeatherCalibration = disabled 与单点配置优先级
    mod.DB.save_settings({"localWeatherCalibration": "disabled"})
    assert mod.is_local_weather_calibration_enabled("P008") is False
    assert mod.is_local_weather_calibration_enabled("P008", True) is True
    mod.DB.save_settings({"microWeatherConfig.P008": {"enable_local_calibration": True}})
    assert mod.is_local_weather_calibration_enabled("P008") is True
    assert mod.is_local_weather_calibration_enabled("P008", False) is False


def test_multi_source_nwp_auto_weighting_and_outlier_guard(tmp_path: Path, monkeypatch) -> None:
    """验证多源 NWP 按要素 1/RMSE² 自动定权（风速/辐射各选最准源）与单源离群故障尖峰熔断。"""
    mod = _load_isolated_serve_web(tmp_path, monkeypatch)
    base_ts = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    issued = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc).isoformat()

    # 仅保留 3 个测试信源，清空默认旧缓存避免干扰
    with mod.DB.connection() as conn:
        conn.execute("DELETE FROM weather_db.nwp_forecasts WHERE point_id='P008'")
        conn.execute("DELETE FROM weather_db.weather_observations WHERE point_id='P008'")
        conn.execute("UPDATE weather_db.nwp_sources SET enabled=0")
        for sid in ("openmeteo-icon", "solcast-solar", "noaa-gfs"):
            conn.execute("UPDATE weather_db.nwp_sources SET enabled=1 WHERE source_id=?", (sid,))

    obs_rows = []
    nwp_rows = []
    for i in range(48):
        ts = (base_ts + timedelta(minutes=15 * i)).isoformat()
        true_ws = 8.0 + 2.0 * np.sin(2.0 * np.pi * i / 48.0)
        true_tp = -6.0 + 1.5 * np.cos(2.0 * np.pi * i / 48.0)
        true_sr = max(0.0, 350.0 * np.sin(np.pi * i / 48.0))
        obs_rows.append({
            "point_id": "P008",
            "timestamp_utc": ts,
            "wind_speed_mps": float(true_ws),
            "temperature_c": float(true_tp),
            "solar_radiation_wm2": float(true_sr),
            "source": "polar_aws_station",
            "quality_code": "valid",
        })
        # openmeteo-icon: 风速极准 (±0.15 m/s)，但辐射误差大 (+140 W/m²)
        nwp_rows.append({
            "source_id": "openmeteo-icon", "point_id": "P008", "issued_at_utc": issued,
            "target_time_utc": ts, "horizon": "day_ahead",
            "wind_speed_mps": float(true_ws + 0.15), "temperature_c": float(true_tp + 0.3),
            "solar_radiation_wm2": float(true_sr + 140.0), "quality_score": 0.95,
        })
        # solcast-solar: 辐射极准 (±5 W/m²)，但风速误差大 (+4.5 m/s)
        nwp_rows.append({
            "source_id": "solcast-solar", "point_id": "P008", "issued_at_utc": issued,
            "target_time_utc": ts, "horizon": "day_ahead",
            "wind_speed_mps": float(true_ws + 4.5), "temperature_c": float(true_tp + 2.8),
            "solar_radiation_wm2": float(true_sr + 5.0), "quality_score": 0.95,
        })
        # noaa-gfs: 中等精度，但在 i==10 出现 +40 m/s 的传感器/报文离群故障尖峰
        spike = 40.0 if i == 10 else 0.0
        nwp_rows.append({
            "source_id": "noaa-gfs", "point_id": "P008", "issued_at_utc": issued,
            "target_time_utc": ts, "horizon": "day_ahead",
            "wind_speed_mps": float(true_ws + 1.4 + spike), "temperature_c": float(true_tp - 1.2),
            "solar_radiation_wm2": float(true_sr + 75.0), "quality_score": 0.9,
        })

    mod.DB.save_weather_observations(obs_rows)
    mod.DB.save_nwp_forecasts(nwp_rows)

    # 1. 自动按要素 1/RMSE² 定权
    opt = mod.optimize_nwp_weights("P008", "day_ahead", save=True)
    w_ws = opt["weights_by_metric"]["wind_speed_mps"]
    w_sr = opt["weights_by_metric"]["solar_radiation_wm2"]
    assert opt["modes_by_metric"]["wind_speed_mps"] == "observed_inv_rmse2"
    assert opt["modes_by_metric"]["solar_radiation_wm2"] == "observed_inv_rmse2"
    assert w_ws["openmeteo-icon"] > 0.70, f"风速最优源 openmeteo-icon 应获得主导权重: {w_ws}"
    assert w_ws["openmeteo-icon"] > w_ws["solcast-solar"]
    assert w_sr["solcast-solar"] > 0.70, f"辐射最优源 solcast-solar 应获得主导权重: {w_sr}"
    assert w_sr["solcast-solar"] > w_sr["openmeteo-icon"]

    # 2. 验证单源离群尖峰自动降权熔断（i==10 时 noaa-gfs 为 true_ws + 41.4 m/s，融合值不应被拉飞）
    idx = pd.date_range(start=base_ts, periods=48, freq="15min", tz="UTC")
    eq_w = {"openmeteo-icon": 0.333, "solcast-solar": 0.333, "noaa-gfs": 0.334}
    fused = mod._fuse_nwp_rows_to_index(nwp_rows, idx, eq_w, {"openmeteo-icon", "solcast-solar", "noaa-gfs"})
    assert fused is not None
    spike_true_ws = float(obs_rows[10]["wind_speed_mps"])
    fused_at_spike = float(fused.iloc[10]["wind_speed_mps"])
    # 若无离群熔断，等权平均会被拉高约 +15 m/s；有离群熔断后偏移应控制在 < 4.5 m/s 内
    assert abs(fused_at_spike - spike_true_ws) < 4.5, (
        f"单源 +40m/s 离群故障尖峰未被有效熔断: true={spike_true_ws:.2f}, fused={fused_at_spike:.2f}"
    )

    # 3. 验证 /api/nwp-compare 已采用按要素权重并输出 weights_source
    cmp_ws = mod.build_nwp_compare_payload("P008", "day_ahead", "wind_speed_mps")
    cmp_sr = mod.build_nwp_compare_payload("P008", "day_ahead", "solar_radiation_wm2")
    assert cmp_ws["weights_source"] == "point:P008:wind_speed_mps"
    assert cmp_sr["weights_source"] == "point:P008:solar_radiation_wm2"
    assert cmp_ws["metric_weights"]["openmeteo-icon"] > cmp_sr["metric_weights"]["openmeteo-icon"]


