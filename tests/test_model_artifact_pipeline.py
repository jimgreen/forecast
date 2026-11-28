"""验证模型训练落盘、权重文件反序列化推理、生效切换、显式选模运行与 RTDB 目录一致性。"""

from __future__ import annotations

import importlib.util
import json
import sys
import threading
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import storage  # noqa: E402
from forecast_pipeline.model import Ridge15MinForecaster  # noqa: E402
from forecast_pipeline.pipeline import IntegratedForecastPipeline  # noqa: E402


def _load_serve_web(tmp_path: Path, monkeypatch):
    """在隔离临时目录加载 serve_web（三库与模型目录全部隔离，不触碰生产数据）。"""
    db_dir = tmp_path / "sqldb"
    model_dir = tmp_path / "models"
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_dir / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_dir / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_dir / "renewgen.db")
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
    spec = importlib.util.spec_from_file_location("serve_web_model_artifact_test", ROOT / "scripts" / "serve_web.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _req(url: str, method: str = "GET", payload: dict | None = None) -> dict:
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


def test_forecaster_artifact_roundtrip_exact_equivalence() -> None:
    """验证 Ridge15MinForecaster 与 IntegratedForecastPipeline 权重导出/加载推理完全一致。"""
    demo = pd.read_csv(ROOT / "demo_week_ahead_forecast.csv").rename(columns={"Unnamed: 0": "timestamp"})
    train_df = demo.iloc[:-48].copy()
    future_weather = demo.iloc[-48:][["timestamp", "wind_speed_mps", "temperature_c", "solar_radiation_wm2"]].copy()
    targets = ("pv_power_kw", "wind_power_kw", "load_kw")
    limits = {"pv_power_kw": 120.0, "wind_power_kw": 140.0, "load_kw": 260.0}

    fitted = IntegratedForecastPipeline().fit(train_df, targets=targets, capacity_limits=limits)
    pred_direct = fitted.predict("ultrashort", future_weather=future_weather)

    assert fitted.model is not None
    artifact = fitted.model.to_artifact()
    loaded = IntegratedForecastPipeline.from_artifact(train_df, artifact, targets=targets, capacity_limits=limits)
    pred_loaded = loaded.predict("ultrashort", future_weather=future_weather)

    for col in targets:
        diff = np.max(np.abs(pred_direct[col].to_numpy() - pred_loaded[col].to_numpy()))
        assert diff < 1e-12, f"{col} 加载推理与直接推理存在偏差: {diff}"

    # 校验维度损坏文件会明确报错
    bad = {**artifact, "coefficients": {"pv_power_kw": [1.0, 2.0]}}
    try:
        Ridge15MinForecaster.from_artifact(bad, targets=("pv_power_kw",))
        raise AssertionError("维度错误的模型文件应当报错")
    except ValueError:
        pass


def test_train_artifact_activate_explicit_run_and_fallback_e2e(tmp_path: Path, monkeypatch) -> None:
    """端到端验证训练落盘 → 自动唯一生效 → 读磁盘权重推理 → 切换生效 → 显式指定模型 → 兜底与删除。"""
    mod = _load_serve_web(tmp_path, monkeypatch)
    server = ThreadingHTTPServer(("127.0.0.1", 0), mod.Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        # 1. 对 P002 连续训练两个模型 A、B，验证文件落盘且仅最新模型 B 为 active
        tr_a = _req(f"{base}/api/train", "POST", {
            "point_id": "P002",
            "horizon": "day_ahead",
            "target_kind": "energy",
            "strategy": "hybrid_ridge",
            "window_size": 192,
        })
        model_a_id = tr_a["results"][0]["model_id"]
        path_a = Path(tr_a["results"][0]["artifact_path"])
        assert path_a.is_file()

        tr_b = _req(f"{base}/api/train", "POST", {
            "point_id": "P002",
            "horizon": "day_ahead",
            "target_kind": "energy",
            "strategy": "ridge_baseline",
            "window_size": 192,
        })
        model_b_id = tr_b["results"][0]["model_id"]
        path_b = Path(tr_b["results"][0]["artifact_path"])
        assert path_b.is_file()

        models = {m["model_id"]: m for m in _req(f"{base}/api/models?point_id=P002")["models"]}
        assert models[model_b_id]["status"] == "active" and models[model_b_id]["is_active"] is True
        assert models[model_a_id]["status"] == "retired" and models[model_a_id]["is_active"] is False

        # 2. 改写模型 B 的磁盘权重为常量截距 77.5 kW，验证预测确实从磁盘文件读取权重而非现场重训
        art_b = json.loads(path_b.read_text(encoding="utf-8"))
        art_b["coefficients"]["wind_power_kw"] = [77.5] + [0.0] * 23
        path_b.write_text(json.dumps(art_b, ensure_ascii=False, indent=2), encoding="utf-8")

        run_auto = _req(f"{base}/api/run", "POST", {
            "point_ids": ["P002"],
            "horizon": "day_ahead",
            "kind": "energy",
            "trigger": "manual",
        })
        res_auto = run_auto["results"][0]
        assert res_auto["model_source"] == "artifact_file"
        assert res_auto["model_id"] == model_b_id

        fc_rows = _req(f"{base}/api/forecast?point_id=P002&horizon=day_ahead&run_id={res_auto['run_id']}")["rows"]
        assert fc_rows
        assert all(abs(float(r["wind_power_kw"]) - 77.5) < 1e-6 for r in fc_rows)

        # 3. 切换模型 A 为生效模型，再验证显式指定归档模型 B 启动预测
        act = _req(f"{base}/api/models/activate", "POST", {"model_id": model_a_id})
        assert act["model"]["status"] == "active"
        models_after = {m["model_id"]: m for m in _req(f"{base}/api/models?point_id=P002")["models"]}
        assert models_after[model_a_id]["status"] == "active"
        assert models_after[model_b_id]["status"] == "retired"

        run_explicit = _req(f"{base}/api/run", "POST", {
            "point_ids": ["P002"],
            "horizon": "day_ahead",
            "kind": "energy",
            "trigger": "manual",
            "model_id": model_b_id,
        })
        res_exp = run_explicit["results"][0]
        assert res_exp["model_source"] == "artifact_file"
        assert res_exp["model_id"] == model_b_id

        # 核查 forecast_runs 已持久化记录实际使用的 model_id
        runs = {r["run_id"]: r for r in _req(f"{base}/api/runs?point_id=P002&limit=20")["runs"]}
        assert runs[res_exp["run_id"]]["model_id"] == model_b_id

        # 4. 未训练点位 P009 冷启动走 online_fallback 兜底且正常成功
        run_fb = _req(f"{base}/api/run", "POST", {
            "point_ids": ["P009"],
            "horizon": "day_ahead",
            "kind": "weather",
            "trigger": "manual",
        })
        assert run_fb["results"][0]["model_source"] == "online_fallback"
        assert run_fb["results"][0]["model_id"] is None

        # 5. 删除模型 B：数据库台账与磁盘文件同步删除
        del_res = _req(f"{base}/api/models/{model_b_id}", "DELETE")
        assert del_res["status"] == "deleted"
        assert not path_b.exists()

        # 6. 校验真实 RTDB Native 打开 renewgen.db 读取 forecast_runs 新列无 SchemaError
        rtdb_root = Path(r"D:\codex\rtdb")
        if rtdb_root.is_dir():
            if str(rtdb_root) not in sys.path:
                sys.path.insert(0, str(rtdb_root))
            from core.sqlite_db import SQLiteDatabase  # type: ignore

            rtdb = SQLiteDatabase(mod.DB.renewgen_path.parent, database_file="renewgen.db", native_writable=True)
            try:
                tbl = rtdb.table("forecast_runs")
                matched = tbl.select(where={"run_id": res_exp["run_id"]})
                assert len(matched) == 1
                assert matched[0]["model_id"] == model_b_id
            finally:
                rtdb.close()
    finally:
        server.shutdown()
        server.server_close()
