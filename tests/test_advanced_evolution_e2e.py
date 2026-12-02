"""三大演进能力端到端自动化测试：
1. GBDT 梯度提升树（27 维跨季特征 + 极昼/极夜判别 + JSON 落盘免重训等价推理）；
2. 共形分位区间预测（P10/P50/P90 保序、物理边界、80% 覆盖率、储能备用裕度）；
3. 定时自动滚动更新与防退化守卫（正常滚动生效 + 误差退化拦截保留旧生效模型）。
"""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

import numpy as np
import pandas as pd

from forecast_pipeline.analytics import (
    apply_quantile_bands,
    calibrate_residual_quantiles,
    enrich_dispatch_rows,
    quantile_coverage_metrics,
    summarize_dispatch_series,
)
from forecast_pipeline.model import GBDT15MinForecaster, polar_season_phase
from forecast_pipeline.pipeline import IntegratedForecastPipeline
from forecast_pipeline import storage


def _make_polar_frame(start: str, periods: int = 480) -> pd.DataFrame:
    """构造含真实极地昼夜辐射、风速立方与低温采暖负荷关系的 15 分钟合成数据集。"""
    idx = pd.date_range(start, periods=periods, freq="15min", tz="UTC")
    hours = idx.hour + idx.minute / 60.0
    rng = np.random.default_rng(202612)
    wind = np.clip(9.0 + 4.5 * np.sin(2 * np.pi * np.arange(periods) / 96.0) + rng.normal(0, 0.8, periods), 0.5, 24.0)
    temp = -18.0 + 3.5 * np.sin(2 * np.pi * (hours - 9) / 24.0) + rng.normal(0, 0.5, periods)
    solar = np.maximum(0.0, 420.0 * np.sin(np.pi * (hours - 6.0) / 12.0))
    solar = np.where((hours < 6.0) | (hours > 18.0), 0.0, solar)
    pv = np.clip(solar * 0.24 + rng.normal(0, 1.5, periods), 0.0, 110.0)
    pv = np.where(solar <= 2.0, 0.0, pv)
    wind_p = np.clip(0.11 * (wind ** 3) * 0.55 + rng.normal(0, 2.0, periods), 0.0, 130.0)
    load = np.clip(110.0 + 2.2 * np.maximum(0.0, 18.0 - temp) + 18.0 * np.sin(2 * np.pi * (hours - 8) / 24.0) + rng.normal(0, 2.5, periods), 40.0, 240.0)
    return pd.DataFrame(
        {
            "wind_speed_mps": wind,
            "temperature_c": temp,
            "solar_radiation_wm2": solar,
            "pv_power_kw": pv,
            "wind_power_kw": wind_p,
            "load_kw": load,
        },
        index=idx,
    )


def _load_isolated_serve_web(tmp_path: Path, monkeypatch, module_name: str):
    """在临时目录中隔离加载 serve_web 模块，避免任何测试写入污染生产数据库。"""
    db_root = tmp_path / "rtdb"
    model_dir = tmp_path / "models"
    db_root.mkdir(parents=True, exist_ok=True)
    model_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("FORECAST_DB_DIR", str(db_root))
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_root / "renewgen.db")

    script_path = Path(__file__).resolve().parents[1] / "scripts" / "serve_web.py"
    spec = importlib.util.spec_from_file_location(module_name, script_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_gbdt_forecaster_cross_season_and_artifact_exact_roundtrip() -> None:
    """验证极昼/极夜季相识别、GBDT 27 维特征训练、JSON 免重训精准复现及物理硬边界。"""
    assert polar_season_phase(pd.date_range("2025-12-20T00:00:00Z", periods=96, freq="15min", tz="UTC")) == "polar_day"
    assert polar_season_phase(pd.date_range("2025-06-20T00:00:00Z", periods=96, freq="15min", tz="UTC")) == "polar_night"
    assert polar_season_phase(pd.date_range("2025-03-20T00:00:00Z", periods=96, freq="15min", tz="UTC")) == "transition"

    frame = _make_polar_frame("2025-12-15T00:00:00Z", periods=480)
    train_df = frame.iloc[:-96]
    val_df = frame.iloc[-96:]
    limits = {"pv_power_kw": 110.0, "wind_power_kw": 130.0, "load_kw": 240.0}

    forecaster = GBDT15MinForecaster(
        targets=("pv_power_kw", "wind_power_kw", "load_kw"),
        capacity_limits=limits,
    ).fit(train_df)
    assert forecaster.feature_count == 27
    assert forecaster.season_phase == "polar_day"

    pred_direct = forecaster.predict(train_df, val_df[["wind_speed_mps", "temperature_c", "solar_radiation_wm2"]])
    artifact = json.loads(json.dumps(forecaster.to_artifact(), ensure_ascii=False))
    assert artifact["forecaster_class"] == "gbdt_tree"
    assert artifact["polar_season_phase"] == "polar_day"
    assert artifact["feature_count"] == 27

    restored = GBDT15MinForecaster.from_artifact(artifact)
    pred_restored = restored.predict(train_df, val_df[["wind_speed_mps", "temperature_c", "solar_radiation_wm2"]])
    max_diff = float(np.max(np.abs(pred_direct.to_numpy() - pred_restored.to_numpy())))
    assert max_diff < 1e-12

    # 物理硬约束：夜间光伏严格归零、非负且不超装机容量上限
    night_mask = val_df["solar_radiation_wm2"] <= 2.0
    assert bool(night_mask.any())
    assert float(pred_restored.loc[night_mask, "pv_power_kw"].max()) == 0.0
    assert float(pred_restored["pv_power_kw"].max()) <= limits["pv_power_kw"]
    assert float(pred_restored["wind_power_kw"].max()) <= limits["wind_power_kw"]
    assert float(pred_restored["load_kw"].max()) <= limits["load_kw"]
    assert float(pred_restored.min().min()) >= 0.0

    # Pipeline.from_artifact 自动识别并分发 GBDT
    pipe = IntegratedForecastPipeline.from_artifact(train_df.reset_index().rename(columns={"index": "timestamp"}), artifact)
    assert isinstance(pipe.model, GBDT15MinForecaster)


def test_quantile_bands_coverage_and_dispatch_storage_reserve() -> None:
    """验证共形分位 P10/P50/P90 严格保序、夜间归零、80% 覆盖率及储能建议备用裕度。"""
    idx = pd.date_range("2025-04-01T00:00:00Z", periods=96, freq="15min", tz="UTC")
    rng = np.random.default_rng(99)
    hours = idx.hour + idx.minute / 60.0
    solar = pd.Series(np.where((hours >= 6) & (hours <= 18), 320.0 * np.sin(np.pi * (hours - 6) / 12.0), 0.0), index=idx)
    pred = pd.Series(np.where(solar > 2.0, solar * 0.25, 0.0), index=idx)
    actual = pd.Series(np.where(solar > 2.0, np.clip(pred + rng.normal(0, 6.0, len(idx)), 0.0, 110.0), 0.0), index=idx)

    q_info = calibrate_residual_quantiles(actual, pred)
    assert q_info["samples"] == 96
    p10, p50, p90 = apply_quantile_bands(
        pred,
        q_info,
        target="pv_power_kw",
        upper_limit=110.0,
        solar_radiation=solar,
    )
    assert bool((p10 <= p50 + 1e-9).all())
    assert bool((p50 <= p90 + 1e-9).all())
    assert float(p10.min()) >= 0.0
    assert float(p90.max()) <= 110.0
    night = solar <= 2.0
    assert float(p10[night].max()) == 0.0 and float(p90[night].max()) == 0.0

    cov = quantile_coverage_metrics(actual, p10, p90)
    assert cov["picp_80"] is not None and 50.0 <= cov["picp_80"] <= 100.0
    assert cov["interval_width"] is not None and cov["interval_width"] > 0

    rows = [
        {"timestamp": ts.isoformat(), "pv_power_kw": 30.0, "wind_power_kw": 45.0, "load_kw": 120.0}
        for ts in idx[:16]
    ]
    enriched = enrich_dispatch_rows(
        rows,
        quantile_map={
            "renewable_power_kw": {"q10": -12.0, "q50": 0.0, "q90": 11.0, "samples": 96},
            "load_kw": {"q10": -8.0, "q50": 0.0, "q90": 14.0, "samples": 96},
        },
    )
    row0 = enriched[0]
    assert row0["renewable_p10_kw"] <= row0["renewable_p50_kw"] <= row0["renewable_p90_kw"]
    assert row0["load_p10_kw"] <= row0["load_p50_kw"] <= row0["load_p90_kw"]
    assert row0["storage_reserve_kw"] is not None and row0["storage_reserve_kw"] > 0
    summary = summarize_dispatch_series(enriched)
    assert summary["peak_storage_reserve_kw"] is not None and summary["peak_storage_reserve_kw"] > 0
    assert summary["avg_storage_reserve_kw"] is not None and summary["avg_storage_reserve_kw"] > 0


def test_serve_web_gbdt_training_five_model_ensemble_and_auto_rolling_guard_e2e(tmp_path: Path, monkeypatch) -> None:
    """验证 serve_web 全链路：GBDT 训练落盘免重训推理、5 模型对比带置信区间、自动滚动更新及防退化守卫。"""
    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_evolution_e2e")

    # 1. 训练并落盘 GBDT 模型
    trained = sw.train_model("P001", "energy", "day_ahead", "offline", strategy="gbdt_tree", domain="renewable")
    assert trained["status"] == "success"
    assert trained["model_status"] == "active"
    assert trained["polar_season_phase"] in {"polar_day", "transition", "polar_night"}
    art_path = Path(str(trained["artifact_path"]))
    assert art_path.exists()
    art = json.loads(art_path.read_text(encoding="utf-8"))
    assert art["forecaster_class"] == "gbdt_tree"
    assert "residual_quantiles" in art and "renewable_power_kw" in art["residual_quantiles"]

    # 2. 用落盘 GBDT 模型直接触发预测推理（走 artifact_file 免重训）
    run_id = sw.new_id("RUN")
    sw.DB.create_run(run_id, "P001", "energy", "day_ahead", "manual")
    sw.execute_run(run_id, "P001", "energy", "day_ahead", domain="renewable", model_id=str(trained["model_id"]))
    runs = [r for r in sw.DB.list_runs(20) if r["run_id"] == run_id]
    assert len(runs) == 1 and runs[0]["status"] == "success"
    assert runs[0]["model_id"] == trained["model_id"]

    # 3. 5 模型对比与集成（含 gbdt_tree + P10/P50/P90 + picp_80）
    cmp = sw.compare_and_ensemble_models("P001", "day_ahead", domain="renewable")
    assert cmp["has_data"] is True
    strat_ids = {m["strategy"] for m in cmp["models"]}
    assert strat_ids == {"hybrid_ridge", "ridge_baseline", "seasonal_persistence", "nonlinear_boost", "gbdt_tree"}
    ptgt = cmp["primary_target"]
    ens_row0 = cmp["ensemble"]["series"][0]
    assert f"{ptgt}_p10" in ens_row0 and f"{ptgt}_p50" in ens_row0 and f"{ptgt}_p90" in ens_row0
    assert ens_row0[f"{ptgt}_p10"] <= ens_row0[f"{ptgt}_p50"] <= ens_row0[f"{ptgt}_p90"]
    assert cmp["ensemble"]["metrics"]["picp_80"] is not None

    # 4. 正常自动滚动更新生效
    roll_ok = sw.run_auto_rolling_updates(force=True, point_ids=["P001"], domain="renewable", horizon="day_ahead")
    assert roll_ok["status"] == "completed"
    assert roll_ok["total"] >= 1
    assert roll_ok["activated"] >= 1

    # 5. 模拟旧生效模型极其优秀（极低验证 MAE），验证防退化守卫拦截劣质滚动更新并保留旧模型
    active_before = next(
        m for m in sw.DB.list_models(point_id="P001", horizon="day_ahead", domain="renewable", target_kind="energy")
        if m["status"] == "active"
    )
    prev_mid = str(active_before["model_id"])
    with sw.DB.connection() as conn:
        fake_metrics = dict(active_before["metrics"])
        for col in ("pv_power_kw", "wind_power_kw"):
            if isinstance(fake_metrics.get(col), dict):
                fake_metrics[col] = {**fake_metrics[col], "mae": 0.0001}
        conn.execute(
            "UPDATE model_registry SET metrics_json=? WHERE model_id=?",
            (json.dumps(fake_metrics, ensure_ascii=False), prev_mid),
        )

    roll_guarded = sw.run_auto_rolling_updates(
        force=True,
        point_ids=["P001"],
        domain="renewable",
        horizon="day_ahead",
        guard_mode_override="anti_degrade",
    )
    assert roll_guarded["kept_previous"] >= 1
    assert any(it.get("guard_action") == "kept_previous" and it.get("previous_model_id") == prev_mid for it in roll_guarded["items"])

    # 确认旧模型依然保持唯一 active，且审计日志已写入 guarded_keep
    active_after = next(
        m for m in sw.DB.list_models(point_id="P001", horizon="day_ahead", domain="renewable", target_kind="energy")
        if m["status"] == "active"
    )
    assert active_after["model_id"] == prev_mid
    updates = sw.DB.list_model_updates(10)
    assert any(u["status"] == "success" and u["details"].get("guard_action") == "kept_previous" for u in updates)

    # 6. 验证预测总览接口 /api/daily-dashboard 透出极地季相、P10/P90 置信带与储能备用汇总
    dd = sw.build_daily_dashboard_payload(point_id="P001", day="today", target_date="2025-04-01")
    assert dd["polar_season_phase"] in {"polar_day", "transition", "polar_night"}
    assert "reserve_summary" in dd and "interval_coverage" in dd
    assert dd["reserve_summary"]["peak_storage_reserve_kw"] is not None
    assert any(r.get("renewable_power_kw_p10") is not None and r.get("renewable_power_kw_p90") is not None for r in dd["series"])
    assert any(r.get("storage_reserve_kw") is not None for r in dd["series"])


def test_static_security_etag_304_and_rolling_concurrency_lock(tmp_path: Path, monkeypatch) -> None:
    """验证静态路径安全隔离（禁源码泄露）、ETag 304 协商缓存以及滚动更新并发互斥锁。"""
    import http.client
    import threading
    from http.server import ThreadingHTTPServer

    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_sec_opt")

    # 1. 验证并发互斥锁：占锁期间并发触发立即返回 busy
    assert sw._ROLLING_LOCK.acquire(blocking=False) is True
    try:
        busy_res = sw.run_auto_rolling_updates(force=True)
        assert busy_res["status"] == "busy"
        assert busy_res["reason"] == "rolling_update_in_progress"
    finally:
        sw._ROLLING_LOCK.release()

    # 2. 启动临时 HTTP 服务验证静态路径安全与 ETag 304
    server = ThreadingHTTPServer(("127.0.0.1", 0), sw.Handler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        # 严禁暴露后端源码或路径穿越
        for forbidden in ("/scripts/serve_web.py", "/web/../scripts/serve_web.py", "/pyproject.toml"):
            conn.request("GET", forbidden)
            resp = conn.getresponse()
            resp.read()
            assert resp.status == 404, f"{forbidden} 不应可访问，实际返回 {resp.status}"

        # 合法 /web/ 静态文件返回 ETag，复请求带 If-None-Match 返回 304
        conn.request("GET", "/web/portal/app.js")
        r1 = conn.getresponse()
        body1 = r1.read()
        assert r1.status == 200 and len(body1) > 1000
        etag = r1.getheader("ETag")
        assert etag

        conn.request("GET", "/web/portal/app.js", headers={"If-None-Match": etag})
        r2 = conn.getresponse()
        r2.read()
        assert r2.status == 304
        conn.close()
    finally:
        server.shutdown()
        server.server_close()


def test_pipeline_cache_supports_gbdt_and_daily_bundle_equivalence(tmp_path: Path, monkeypatch) -> None:
    """验证 PipelineCache 同时缓存 ridge 与 gbdt_tree 且不串味，及 query_daily_bundle 与单查等价。"""
    from forecast_pipeline.cache import PipelineCache

    frame = _make_polar_frame("2025-12-15T00:00:00Z", periods=240)
    cache = PipelineCache(maxsize=8)
    p_ridge = cache.get(frame, ("pv_power_kw",), {"pv_power_kw": 110.0}, "unit", forecaster_type="ridge")
    p_gbdt1 = cache.get(frame, ("pv_power_kw",), {"pv_power_kw": 110.0}, "unit", forecaster_type="gbdt_tree")
    p_gbdt2 = cache.get(frame, ("pv_power_kw",), {"pv_power_kw": 110.0}, "unit", forecaster_type="gbdt_tree")
    assert p_gbdt1 is p_gbdt2
    assert p_gbdt1 is not p_ridge
    assert isinstance(p_gbdt1.model, GBDT15MinForecaster)

    sw = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_bundle_eq")
    bundle = sw.DB.query_daily_bundle("P001", "P008", "2025-04-01T00:00:00+00:00", "2025-04-01T23:45:00+00:00")
    single_ren = sw.DB.query_measurements_in_range("P001", "renewable_power_kw", "2025-04-01T00:00:00+00:00", "2025-04-01T23:45:00+00:00")
    assert len(bundle["actual"]["renewable_power_kw"]) == len(single_ren)
    assert len(bundle["actual"]["renewable_power_kw"]) > 0
    sw.DB.close()
