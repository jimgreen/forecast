"""DeepSeek + Agent Harness AI 助手端到端自动化测试。

全部运行于隔离临时三库，绝不触碰生产数据库：
1. 配置持久化、API Key 脱敏（/api/ai/config 与 /api/settings 双重防泄露）与清除密钥；
2. DeepSeek 多步 Function Calling 循环（只读自动执行 -> 高危写库挂起审批 -> 确认后真实落库并续写总结）；
3. 高危审批拒绝保护（拒绝后不修改数据库与模型注册表）；
4. 离线 Harness 兜底与 Web REST API（/api/ai/config, /api/ai/chat, /api/ai/approve, /api/ai/session/reset）端到端验证。
"""

from __future__ import annotations

import importlib.util
import json
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from forecast_pipeline import ForecastAIHarness, storage  # noqa: E402


def _load_isolated_serve_web(tmp_path: Path, monkeypatch, module_name: str):
    db_root = tmp_path / "rtdb"
    model_dir = tmp_path / "models"
    db_root.mkdir(parents=True, exist_ok=True)
    model_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("FORECAST_DB_DIR", str(db_root))
    monkeypatch.setenv("FORECAST_RENEWGEN_DB_PATH", str(db_root / "renewgen.db"))
    monkeypatch.setenv("FORECAST_LOAD_DB_PATH", str(db_root / "load.db"))
    monkeypatch.setenv("FORECAST_WEATHER_DB_PATH", str(db_root / "weather.db"))
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    monkeypatch.setattr(storage, "DEFAULT_DB_DIR", db_root)
    monkeypatch.setattr(storage, "DEFAULT_RENEWGEN_DB_PATH", db_root / "renewgen.db")
    monkeypatch.setattr(storage, "DEFAULT_LOAD_DB_PATH", db_root / "load.db")
    monkeypatch.setattr(storage, "DEFAULT_WEATHER_DB_PATH", db_root / "weather.db")
    monkeypatch.setattr(storage, "DEFAULT_DB_PATH", db_root / "renewgen.db")

    spec = importlib.util.spec_from_file_location(module_name, ROOT / "scripts" / "serve_web.py")
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_ai_config_persistence_and_secret_masking(tmp_path: Path, monkeypatch) -> None:
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_cfg")
    try:
        harness = ForecastAIHarness(service=svc)
        init_cfg = harness.get_public_config()
        assert init_cfg["mode"] == "offline_harness"
        assert init_cfg["has_api_key"] is False
        assert init_cfg["tools_count"] == 14

        saved = harness.save_config(
            {
                "api_key": "sk-test-deepseek-secret-6789",
                "model": "deepseek-reasoner",
                "base_url": "https://api.deepseek.com/",
                "max_steps": 8,
                "require_approval_for_write": True,
            }
        )
        assert saved["mode"] == "deepseek"
        assert saved["has_api_key"] is True
        assert saved["model"] == "deepseek-reasoner"
        assert saved["max_steps"] == 8
        assert "secret" not in json.dumps(saved)
        assert saved["api_key_masked"].startswith("sk-t") and saved["api_key_masked"].endswith("6789")

        # 传空字符串或掩码不会覆盖已保存密钥
        kept = harness.save_config({"api_key": saved["api_key_masked"], "model": "deepseek-chat"})
        assert kept["has_api_key"] is True
        assert kept["model"] == "deepseek-chat"

        cleared = harness.save_config({"clear_api_key": True})
        assert cleared["has_api_key"] is False
        assert cleared["mode"] == "offline_harness"
    finally:
        svc.DB.close()


def test_deepseek_multistep_tool_loop_and_high_risk_approval(tmp_path: Path, monkeypatch) -> None:
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_ds")
    try:
        harness = ForecastAIHarness(service=svc)
        harness.save_config({"api_key": "sk-mock-deepseek-12345678", "model": "deepseek-chat"})

        call_seq = {"step": 0}

        def _fake_deepseek(cfg, messages, tools):
            call_seq["step"] += 1
            step = call_seq["step"]
            assert any(t["function"]["name"] == "forecast_train_model" for t in tools)
            if step == 1:
                # 第 1 轮：调只读工具查健康状态
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call_read_1",
                                        "type": "function",
                                        "function": {
                                            "name": "forecast_get_system_health",
                                            "arguments": "{}",
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            if step == 2:
                # 确认第 1 轮只读工具真实结果已回填至消息上下文
                tool_msgs = [m for m in messages if m.get("role") == "tool" and m.get("tool_call_id") == "call_read_1"]
                assert tool_msgs and "polar_season_phase" in tool_msgs[-1]["content"]
                # 第 2 轮：请求高危写库工具训练 GBDT 模型
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "准备为 P001 新能源域训练 GBDT 日前模型，请确认：",
                                "tool_calls": [
                                    {
                                        "id": "call_train_1",
                                        "type": "function",
                                        "function": {
                                            "name": "forecast_train_model",
                                            "arguments": json.dumps(
                                                {
                                                    "point_id": "P001",
                                                    "domain": "renewable",
                                                    "horizon": "day_ahead",
                                                    "strategy": "gbdt_tree",
                                                    "window_days": 14,
                                                    "mode": "offline",
                                                }
                                            ),
                                        },
                                    }
                                ],
                            }
                        }
                    ]
                }
            # 第 3 轮：审批通过后，DeepSeek 基于真实训练结果收口
            tool_msgs = [m for m in messages if m.get("role") == "tool" and m.get("tool_call_id") == "call_train_1"]
            assert tool_msgs and "MDL-" in tool_msgs[-1]["content"]
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "P001 新能源 GBDT 日前模型已完成训练并激活。",
                        }
                    }
                ]
            }

        monkeypatch.setattr(harness, "_call_deepseek_api", _fake_deepseek)

        before_models = len(svc.DB.list_models(point_id="P001", limit=100))
        res1 = harness.chat(
            "检查状态并为 P001 训练一个 GBDT 日前模型",
            context={"route": "/training", "domain": "renewable", "point_id": "P001", "horizon": "day_ahead"},
        )
        assert res1["mode"] == "deepseek"
        assert len(res1["tool_trace"]) == 1
        assert res1["tool_trace"][0]["tool"] == "forecast_get_system_health"
        assert len(res1["pending_approvals"]) == 1
        ap = res1["pending_approvals"][0]
        assert ap["tool"] == "forecast_train_model"
        assert ap["risk_level"] == "high_risk_write"
        assert ap["destructive"] is True
        # 未确认前绝不落库训练
        assert len(svc.DB.list_models(point_id="P001", limit=100)) == before_models

        # 确认执行高危审批
        res2 = harness.resolve_approval(ap["approval_id"], approved=True)
        assert res2["decision"] == "approved"
        assert res2["refresh_required"] is True
        assert "GBDT" in res2["reply"]
        assert len(svc.DB.list_models(point_id="P001", limit=100)) == before_models + 1
    finally:
        svc.DB.close()


def test_offline_harness_web_api_and_reject_approval_e2e(tmp_path: Path, monkeypatch) -> None:
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_http")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"
        with httpx.Client(timeout=30.0) as client:
            # 1. 查询配置与 /api/settings 脱敏校验
            r_cfg = client.get(f"{base}/api/ai/config")
            assert r_cfg.status_code == 200
            assert r_cfg.json()["mode"] == "offline_harness"

            r_save = client.post(f"{base}/api/ai/config", json={"api_key": "sk-secret-hide-me-9999"})
            assert r_save.status_code == 200
            r_settings = client.get(f"{base}/api/settings")
            assert "sk-secret-hide-me-9999" not in r_settings.text
            client.post(f"{base}/api/ai/config", json={"clear_api_key": True})

            # 2. 离线调度简报 + 五模型诊断 + NWP 赛马
            r_disp = client.post(
                f"{base}/api/ai/chat",
                json={"message": "生成 P001 的调度简报与储能备用建议", "context": {"point_id": "P001", "domain": "renewable"}},
            )
            assert r_disp.status_code == 200
            d_json = r_disp.json()
            assert d_json["mode"] == "offline_harness"
            assert any(tr["tool"] == "forecast_get_dispatch" for tr in d_json["tool_trace"])
            assert "建议储能旋转备用（峰）" in d_json["reply"] and "kW" in d_json["reply"]
            sid = d_json["session_id"]

            r_eval = client.post(
                f"{base}/api/ai/chat",
                json={"session_id": sid, "message": "做 P001 五模型精度诊断", "context": {"point_id": "P001", "domain": "renewable"}},
            )
            assert r_eval.status_code == 200
            assert any(tr["tool"] == "forecast_compare_models" for tr in r_eval.json()["tool_trace"])

            # 3. 写库请求走审批卡 → 拒绝后不新增运行
            before_runs = len(svc.DB.list_runs(limit=100, point_id="P001"))
            r_req = client.post(
                f"{base}/api/ai/chat",
                json={"session_id": sid, "message": "触发 P001 日前预测", "context": {"point_id": "P001", "domain": "renewable"}},
            )
            assert r_req.status_code == 200
            approvals = r_req.json()["pending_approvals"]
            assert len(approvals) == 1 and approvals[0]["tool"] == "forecast_run_prediction"

            r_rej = client.post(
                f"{base}/api/ai/approve",
                json={"approval_id": approvals[0]["approval_id"], "approved": False},
            )
            assert r_rej.status_code == 200
            assert r_rej.json()["decision"] == "rejected"
            assert len(svc.DB.list_runs(limit=100, point_id="P001")) == before_runs

            # 4. 再次请求并同意执行 → 真实落库新增运行批次
            r_req2 = client.post(
                f"{base}/api/ai/chat",
                json={"session_id": sid, "message": "触发 P001 日前预测", "context": {"point_id": "P001", "domain": "renewable"}},
            )
            apr_id2 = r_req2.json()["pending_approvals"][0]["approval_id"]
            r_ok = client.post(
                f"{base}/api/ai/approve",
                json={"approval_id": apr_id2, "approved": True},
            )
            assert r_ok.status_code == 200
            assert r_ok.json()["decision"] == "approved"
            assert r_ok.json()["refresh_required"] is True
            assert len(svc.DB.list_runs(limit=100, point_id="P001")) == before_runs + 1

            # 5. 清空会话
            r_reset = client.post(f"{base}/api/ai/session/reset", json={"session_id": sid})
            assert r_reset.status_code == 200 and r_reset.json()["status"] == "reset"
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_mcp_bridge()
        svc.DB.close()
