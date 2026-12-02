"""新能源预测与负荷预测端到端回归测试（P0+P1 全链路物理边界、域隔离与实时对齐验收）。"""

from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import storage  # noqa: E402


def _load_isolated_serve_web(tmp_path: Path, monkeypatch, mod_name: str):
    """在完全隔离临时目录加载 serve_web，确保不触碰真实生产数据库与模型目录。"""
    db_dir = tmp_path / "sqldb"
    model_dir = tmp_path / "models"
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_dir / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_dir / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
    spec = importlib.util.spec_from_file_location(mod_name, ROOT / "scripts" / "serve_web.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _seed_polar_realistic_dataset(sw, train_n: int = 864):
    """构造 10 天（960 点）物理逼真的极地测试集，前 9 天入库训练，第 10 天留作验证/事后评价。"""
    idx = pd.date_range("2026-11-22T00:00:00Z", periods=960, freq="15min", tz="UTC")
    h = idx.hour + idx.minute / 60.0
    rng = np.random.default_rng(42)
    rad = np.where((h >= 6.0) & (h <= 19.0), 650.0 * np.sin(np.pi * (h - 6.0) / 13.0), 0.0)
    rad = np.clip(rad + np.where(rad > 0, rng.normal(0, 15, len(idx)), 0.0), 0.0, 900.0)
    temp = -15.0 + 4.0 * np.sin(2 * np.pi * (h - 9) / 24.0) + rng.normal(0, 0.5, len(idx))
    wspd = np.clip(9.0 + 3.5 * np.sin(2 * np.pi * np.arange(len(idx)) / 140.0) + rng.normal(0, 0.4, len(idx)), 1.0, 22.0)

    pv_p005 = np.where(
        rad <= 5.0,
        0.0,
        np.clip(120.0 * (rad / 850.0) * (1.0 - 0.003 * (temp + 10.0)) + rng.normal(0, 1.5, len(idx)), 0.0, 120.0),
    )
    wind_p004 = np.where(
        wspd < 3.0,
        0.0,
        np.clip(140.0 * ((np.minimum(wspd, 12.0) - 3.0) / 9.0) ** 2.2 + rng.normal(0, 2.0, len(idx)), 0.0, 140.0),
    )
    load_p007 = np.clip(
        32.0 + 0.9 * np.maximum(0.0, 10.0 - temp) + 5.0 * np.sin(2 * np.pi * (h - 7) / 24.0) + rng.normal(0, 1.0, len(idx)),
        10.0,
        65.0,
    )

    for w_pid in ("P008", "P009"):
        sw.DB.save_weather_observations([
            {
                "point_id": w_pid,
                "timestamp_utc": ts.isoformat(),
                "wind_speed_mps": float(w),
                "temperature_c": float(t),
                "solar_radiation_wm2": float(r),
                "source": "local_station",
            }
            for ts, w, t, r in zip(idx, wspd, temp, rad)
        ])

    sw.DB.save_energy_measurements([
        {"point_id": "P005", "timestamp_utc": idx[i].isoformat(), "pv_power_kw": float(pv_p005[i]), "source": "polar_scada"}
        for i in range(train_n)
    ])
    sw.DB.save_energy_measurements([
        {"point_id": "P004", "timestamp_utc": idx[i].isoformat(), "wind_power_kw": float(wind_p004[i]), "source": "polar_scada"}
        for i in range(train_n)
    ])
    sw.DB.save_energy_measurements([
        {"point_id": "P007", "timestamp_utc": idx[i].isoformat(), "load_kw": float(load_p007[i]), "source": "polar_scada"}
        for i in range(train_n)
    ])
    sw.DB.save_energy_measurements([
        {
            "point_id": "P001",
            "timestamp_utc": idx[i].isoformat(),
            "pv_power_kw": float(pv_p005[i]),
            "wind_power_kw": float(wind_p004[i]),
            "load_kw": float(load_p007[i] * 2.5),
            "source": "polar_scada",
        }
        for i in range(train_n)
    ])
    return idx, rad, temp, wspd, pv_p005, wind_p004, load_p007


def test_capacity_limits_no_cross_db_write_and_realtime_anchor(tmp_path: Path, monkeypatch) -> None:
    """验证 P0-1/P0-2/P0-3：装机与负荷上限完整、绝不跨库串写、陈旧实测自动切换实时起报锚点。"""
    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ren_load_p0")

    # P0-3: capacity_limits 包含 load_kw 且 P001 不被 OBJ-GRID 压缩
    lim_p001 = sw.capacity_limits("P001")
    assert lim_p001["pv_power_kw"] == 120.0
    assert lim_p001["wind_power_kw"] == 80.0
    assert lim_p001["load_kw"] == 260.0
    assert sw.capacity_limits("P007") == {"load_kw": 65.0}
    assert sw.capacity_limits("P004") == {"wind_power_kw": 140.0}
    assert sw.capacity_limits("P005") == {"pv_power_kw": 120.0}

    # P0-2 + P0-1: 冷启动执行纯新能源与纯负荷点，验证零跨库串写 + 负荷不超 65kW + 起报锚点对齐当前 UTC
    now_utc = pd.Timestamp(sw.now_dt()).floor("15min")
    for pid, expect_rg, expect_ld, max_load in [
        ("P002", 96, 0, None),
        ("P004", 96, 0, None),
        ("P005", 96, 0, None),
        ("P003", 0, 96, 260.0),
        ("P006", 0, 96, 150.0),
        ("P007", 0, 96, 65.0),
    ]:
        rid = sw.new_id("FC")
        sw.DB.create_run(rid, pid, "energy", "day_ahead", "manual", object_id=pid)
        sw.execute_run(rid, pid, "energy", "day_ahead")
        with sw.DB.connection() as conn:
            rg_cnt = conn.execute("SELECT COUNT(*) FROM main.renewgen_forecasts WHERE run_id=?", (rid,)).fetchone()[0]
            ld_cnt = conn.execute("SELECT COUNT(*) FROM load_db.load_forecasts WHERE run_id=?", (rid,)).fetchone()[0]
            assert rg_cnt == expect_rg, f"{pid} renewgen 串写/缺失: {rg_cnt} != {expect_rg}"
            assert ld_cnt == expect_ld, f"{pid} load 串写/缺失: {ld_cnt} != {expect_ld}"
            if expect_ld > 0:
                ld_row = conn.execute("SELECT MIN(target_time_utc) AS t0, MAX(load_kw) AS mx FROM load_db.load_forecasts WHERE run_id=?", (rid,)).fetchone()
                assert float(ld_row["mx"]) <= float(max_load) + 1e-6, f"{pid} 预测负荷超额: {ld_row['mx']} > {max_load}"
                t0 = pd.Timestamp(ld_row["t0"])
                assert abs((t0 - now_utc).total_seconds()) <= 48 * 3600, f"{pid} 起报时间滞留陈旧历史: {t0}"
            if expect_rg > 0:
                rg_row = conn.execute("SELECT MIN(target_time_utc) AS t0 FROM main.renewgen_forecasts WHERE run_id=?", (rid,)).fetchone()
                t0 = pd.Timestamp(rg_row["t0"])
                assert abs((t0 - now_utc).total_seconds()) <= 48 * 3600, f"{pid} 起报时间滞留陈旧历史: {t0}"


def test_night_pv_zero_and_nonlinear_boost_unbiased(tmp_path: Path, monkeypatch) -> None:
    """验证 P0-4 & P1-2：全 4 种算法夜间 0 辐射光伏严格归零，且 nonlinear_boost 消除极地负荷双倍增益偏差。"""
    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ren_load_phys")
    idx, rad, temp, wspd, _, _, _ = _seed_polar_realistic_dataset(sw, train_n=864)

    hist_p005 = sw.load_power_training_frame("P005").set_index("timestamp")
    fw = pd.DataFrame(
        {"wind_speed_mps": wspd[864:], "temperature_c": temp[864:], "solar_radiation_wm2": rad[864:]},
        index=idx[864:],
    )
    night_mask = fw["solar_radiation_wm2"] <= 5.0
    assert int(night_mask.sum()) >= 30

    for strat in ("hybrid_ridge", "ridge_baseline", "seasonal_persistence", "nonlinear_boost"):
        pred = sw.predict_with_strategy(hist_p005, ("pv_power_kw",), 96, fw, sw.capacity_limits("P005"), strat, f"pv:{strat}")
        night_max = float(pred.loc[night_mask, "pv_power_kw"].max())
        assert night_max == 0.0, f"策略 {strat} 夜间零辐射仍输出非零光伏: {night_max}"

    # P0-4: 极地 -15°C 单体负荷 P007 上 nonlinear_boost 误差与偏差回归合理区间
    res_nb = sw.train_model("P007", "energy", "day_ahead", "offline", strategy="nonlinear_boost", domain="load")
    m_nb = res_nb["metrics"]["load_kw"]
    assert float(m_nb["mae"]) < 2.0, f"nonlinear_boost 负荷 MAE 仍过大: {m_nb}"
    assert abs(float(m_nb["bias"])) < 1.5, f"nonlinear_boost 负荷仍存在系统性偏差: {m_nb}"
    assert float(m_nb["r2"]) > 0.90, f"nonlinear_boost 负荷 R2 异常偏低: {m_nb}"


def test_mixed_point_domain_isolation_and_clean_evaluation(tmp_path: Path, monkeypatch) -> None:
    """验证 P1-1 & P2：混合点 P001 新能源域与负荷域模型独立生效互不覆盖，单目标评价不混算无关全 0 列。"""
    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ren_load_dom")
    idx, _, _, _, _, wind_p004, _ = _seed_polar_realistic_dataset(sw, train_n=864)

    # P1-1: P001 先在新能源域训练 hybrid_ridge，再在负荷域训练 seasonal_persistence，两者均保持 active
    m_ren = sw.train_model("P001", "energy", "day_ahead", "offline", strategy="hybrid_ridge", domain="renewable")
    m_ld = sw.train_model("P001", "energy", "day_ahead", "offline", strategy="seasonal_persistence", domain="load")
    rec_ren = sw.DB.get_model(str(m_ren["model_id"]))
    rec_ld = sw.DB.get_model(str(m_ld["model_id"]))
    assert rec_ren is not None and rec_ren["status"] == "active" and rec_ren["domain"] == "renewable"
    assert rec_ld is not None and rec_ld["status"] == "active" and rec_ld["domain"] == "load"
    assert set(rec_ren["metrics"].keys()) - {"data_quality"} == {"pv_power_kw", "wind_power_kw"}
    assert set(rec_ld["metrics"].keys()) - {"data_quality"} == {"load_kw"}

    # 各自按域检索 active 模型精准命中
    act_ren = sw.DB.get_active_model("P001", "energy", "day_ahead", domain="renewable")
    act_ld = sw.DB.get_active_model("P001", "energy", "day_ahead", domain="load")
    assert act_ren is not None and act_ren["model_id"] == m_ren["model_id"]
    assert act_ld is not None and act_ld["model_id"] == m_ld["model_id"]

    # P2: 纯风电 P004 评价仅统计 wind_power_kw（不再混算 pv_power_kw/load_kw）
    rid = sw.new_id("FC")
    sw.DB.create_run(rid, "P004", "energy", "day_ahead", "manual", object_id="P004")
    sw.execute_run(rid, "P004", "energy", "day_ahead", domain="renewable")
    with sw.DB.connection() as conn:
        fc_times = [r["target_time_utc"] for r in conn.execute("SELECT target_time_utc FROM main.renewgen_forecasts WHERE run_id=? ORDER BY target_time_utc", (rid,)).fetchall()]
    assert len(fc_times) == 96
    # 为该次预测窗口写入对应风电真值
    sw.DB.save_energy_measurements([
        {"point_id": "P004", "timestamp_utc": ts, "pv_power_kw": 0.0, "wind_power_kw": float(wind_p004[864 + i]), "source": "polar_scada"}
        for i, ts in enumerate(fc_times)
    ])
    ev = sw.evaluate_run(rid)
    assert ev["status"] == "success"
    assert list(ev["metrics"].keys()) == ["wind_power_kw"]
    assert ev["sample_count"] == 96
