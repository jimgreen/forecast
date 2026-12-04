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
import time
from concurrent.futures import ThreadPoolExecutor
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
        harness.close()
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
        harness.close()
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
        svc.close_ai_harness()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_ai_steer_cancel_and_history_crud(tmp_path: Path, monkeypatch) -> None:
    """验证实时插入指令(steer)、中止任务(cancel)以及单条/清空历史记录管理。"""
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_steer_cancel")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"
        harness = svc.get_ai_harness()
        harness.save_config({"api_key": "sk-mock-steer-12345678", "model": "deepseek-chat"})

        step1_entered = threading.Event()
        release_step1 = threading.Event()
        cancel_entered = threading.Event()
        release_cancel = threading.Event()
        seen_steer_text: list[str] = []

        def _fake_deepseek(cfg, messages, tools):
            user_joined = "\n".join(str(m.get("content", "")) for m in messages if m.get("role") == "user")
            if "CANCEL_CASE" in user_joined:
                cancel_entered.set()
                release_cancel.wait(timeout=5.0)
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call_cancel_1",
                                        "type": "function",
                                        "function": {"name": "forecast_get_system_health", "arguments": "{}"},
                                    }
                                ],
                            }
                        }
                    ]
                }

            # steer 用例：第 1 轮先等待外部注入 steer，再返回只读工具调用；第 2 轮检查 steer 已写入上下文
            has_tool_result = any(m.get("role") == "tool" for m in messages)
            if not has_tool_result:
                step1_entered.set()
                release_step1.wait(timeout=5.0)
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": "call_steer_1",
                                        "type": "function",
                                        "function": {"name": "forecast_get_system_health", "arguments": "{}"},
                                    }
                                ],
                            }
                        }
                    ]
                }
            for m in messages:
                if m.get("role") == "user" and "请顺带关注极夜备用余量" in str(m.get("content", "")):
                    seen_steer_text.append(str(m["content"]))
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": "已按插入要求核查极夜备用余量并给出结论。",
                        }
                    }
                ]
            }

        monkeypatch.setattr(harness, "_call_deepseek_api", _fake_deepseek)

        client_a = "cli-steer-a"
        headers_a = {"X-Client-Id": client_a}
        steer_result: dict[str, object] = {}

        def _run_steer_chat() -> None:
            with httpx.Client(timeout=30.0) as c:
                r = c.post(
                    f"{base}/api/ai/chat",
                    headers=headers_a,
                    json={"task_id": "tsk-steer-1", "message": "巡检全站状态"},
                )
                steer_result["status"] = r.status_code
                steer_result["body"] = r.json()

        t1 = threading.Thread(target=_run_steer_chat)
        t1.start()
        assert step1_entered.wait(timeout=5.0)

        with httpx.Client(timeout=15.0) as client:
            # 1. 运行中不允许删除该活跃任务
            r_del_active = client.delete(f"{base}/api/ai/history/tsk-steer-1", headers=headers_a)
            assert r_del_active.status_code == 400

            # 2. 其他用户不能向 client_a 的任务插入指令（严格隔离，injected=False）
            r_cross_steer = client.post(
                f"{base}/api/ai/steer",
                headers={"X-Client-Id": "cli-other"},
                json={"task_id": "tsk-steer-1", "text": "越权插入"},
            )
            assert r_cross_steer.status_code == 200
            assert r_cross_steer.json()["injected"] is False

            # 3. client_a 插入补充指令
            r_steer = client.post(
                f"{base}/api/ai/steer",
                headers=headers_a,
                json={"task_id": "tsk-steer-1", "text": "请顺带关注极夜备用余量"},
            )
            assert r_steer.status_code == 200
            assert r_steer.json()["injected"] is True
            assert r_steer.json()["steers_count"] == 1
            release_step1.set()

        t1.join(timeout=10.0)
        assert steer_result["status"] == 200
        body = steer_result["body"]
        assert isinstance(body, dict)
        assert body["status"] == "done"
        assert seen_steer_text, "补充指令应当注入 DeepSeek 多步对话消息中"
        assert "请顺带关注极夜备用余量" in body["steers"]

        # 4. 测试 cancel 中止运行中任务
        cancel_result: dict[str, object] = {}

        def _run_cancel_chat() -> None:
            with httpx.Client(timeout=30.0) as c:
                r = c.post(
                    f"{base}/api/ai/chat",
                    headers=headers_a,
                    json={"task_id": "tsk-cancel-1", "message": "CANCEL_CASE 深度巡检"},
                )
                cancel_result["status"] = r.status_code
                cancel_result["body"] = r.json()

        t2 = threading.Thread(target=_run_cancel_chat)
        t2.start()
        assert cancel_entered.wait(timeout=5.0)

        with httpx.Client(timeout=15.0) as client:
            # 跨用户中止严格隔离，不得影响 client_a 正在运行的任务
            r_cross_cancel = client.post(
                f"{base}/api/ai/cancel",
                headers={"X-Client-Id": "cli-other"},
                json={"task_id": "tsk-cancel-1"},
            )
            assert r_cross_cancel.status_code == 200
            assert r_cross_cancel.json()["status"] == "idle"
            assert r_cross_cancel.json()["cancelled_task_ids"] == []

            r_cancel = client.post(
                f"{base}/api/ai/cancel",
                headers=headers_a,
                json={"task_id": "tsk-cancel-1"},
            )
            assert r_cancel.status_code == 200
            assert r_cancel.json()["status"] == "cancelling"
            assert "tsk-cancel-1" in r_cancel.json()["cancelled_task_ids"]
            release_cancel.set()

        t2.join(timeout=10.0)
        assert cancel_result["status"] == 200
        c_body = cancel_result["body"]
        assert isinstance(c_body, dict) and c_body["status"] == "cancelled"

        # 5. 历史记录查询、单条删除、清空全量校验
        with httpx.Client(timeout=15.0) as client:
            r_hist = client.get(f"{base}/api/ai/history", headers=headers_a)
            assert r_hist.status_code == 200
            ids = [item["task_id"] for item in r_hist.json()["items"]]
            assert "tsk-steer-1" in ids and "tsk-cancel-1" in ids

            # 删除单条历史
            r_del = client.delete(f"{base}/api/ai/history/tsk-cancel-1", headers=headers_a)
            assert r_del.status_code == 200
            ids_after_del = [item["task_id"] for item in client.get(f"{base}/api/ai/history", headers=headers_a).json()["items"]]
            assert "tsk-cancel-1" not in ids_after_del and "tsk-steer-1" in ids_after_del

            # 清空历史
            r_clr = client.post(f"{base}/api/ai/history/clear", headers=headers_a, json={})
            assert r_clr.status_code == 200
            assert client.get(f"{base}/api/ai/history", headers=headers_a).json()["items"] == []
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_ai_harness()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_ai_multi_user_12_clients_concurrent_isolation(tmp_path: Path, monkeypatch) -> None:
    """12 人高并发独立使用 AI 交互压测：会话、历史、高危审批归属与清空操作完全零冲突零串台。"""
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_12users")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"
        user_ids = [f"usr-{idx:02d}" for idx in range(1, 13)]

        def _worker(uid: str) -> dict[str, object]:
            headers = {"X-Client-Id": uid}
            with httpx.Client(timeout=60.0) as client:
                # 1. 每人独立发一条只读分析指令
                r1 = client.post(
                    f"{base}/api/ai/chat",
                    headers=headers,
                    json={
                        "task_id": f"tsk-{uid}-read",
                        "message": f"[{uid}] 生成 P001 调度简报与储能备用建议",
                        "context": {"point_id": "P001", "domain": "renewable"},
                    },
                )
                assert r1.status_code == 200, f"{uid} read failed: {r1.text}"
                j1 = r1.json()
                assert j1["client_id"] == uid
                assert "建议储能旋转备用（峰）" in j1["reply"]

                # 2. 每人独立发起一条高危写库请求（挂起各自审批单）
                r2 = client.post(
                    f"{base}/api/ai/chat",
                    headers=headers,
                    json={
                        "session_id": j1["session_id"],
                        "task_id": f"tsk-{uid}-write",
                        "message": f"[{uid}] 触发 P001 日前预测",
                        "context": {"point_id": "P001", "domain": "renewable"},
                    },
                )
                assert r2.status_code == 200, f"{uid} write req failed: {r2.text}"
                j2 = r2.json()
                assert j2["client_id"] == uid
                assert len(j2["pending_approvals"]) == 1
                return {
                    "uid": uid,
                    "session_id": j1["session_id"],
                    "approval_id": j2["pending_approvals"][0]["approval_id"],
                }

        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(_worker, user_ids))

        assert len(results) == 12
        # 12 人会话 ID 与审批单 ID 必须两两互异
        assert len({r["session_id"] for r in results}) == 12
        assert len({r["approval_id"] for r in results}) == 12

        by_uid = {str(r["uid"]): r for r in results}

        with httpx.Client(timeout=30.0) as client:
            # 1. 跨用户审批越权校验：usr-01 试图操作 usr-02 的审批单必须被拒绝（400）
            r_cross_apr = client.post(
                f"{base}/api/ai/approve",
                headers={"X-Client-Id": "usr-01"},
                json={"approval_id": by_uid["usr-02"]["approval_id"], "approved": True},
            )
            assert r_cross_apr.status_code == 400

            # 2. usr-02 自己拒绝自己的审批单应成功
            r_self_rej = client.post(
                f"{base}/api/ai/approve",
                headers={"X-Client-Id": "usr-02"},
                json={"approval_id": by_uid["usr-02"]["approval_id"], "approved": False},
            )
            assert r_self_rej.status_code == 200
            assert r_self_rej.json()["decision"] == "rejected"

            # 3. 12 人各自历史记录严格隔离：每人仅能看见自己专属的 2 条任务，不含他人前缀
            for uid in user_ids:
                r_h = client.get(f"{base}/api/ai/history", headers={"X-Client-Id": uid})
                assert r_h.status_code == 200
                items = r_h.json()["items"]
                task_ids = {it["task_id"] for it in items}
                assert task_ids == {f"tsk-{uid}-read", f"tsk-{uid}-write"}, f"{uid} history leaked: {task_ids}"

            # 4. usr-01 清空自己历史后，usr-02..usr-12 历史完全不受影响
            r_clr = client.post(f"{base}/api/ai/history/clear", headers={"X-Client-Id": "usr-01"}, json={})
            assert r_clr.status_code == 200
            assert client.get(f"{base}/api/ai/history", headers={"X-Client-Id": "usr-01"}).json()["items"] == []
            for uid in user_ids[1:]:
                items = client.get(f"{base}/api/ai/history", headers={"X-Client-Id": uid}).json()["items"]
                assert len(items) == 2

            # 5. /api/settings 不暴露任何用户的 aiHistory.* 内部持久化键
            r_set = client.get(f"{base}/api/settings")
            assert r_set.status_code == 200
            assert "aiHistory." not in r_set.text
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_ai_harness()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_ai_multi_user_60_clients_concurrent_isolation(tmp_path: Path, monkeypatch) -> None:
    """60 人（超出 50 人指标 20%）真并发独立交互压测：高并发接入、独立 WAL 历史分库、审批防越权全链路零冲突。"""
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_60users")
    httpd = svc.HighConcurrencyHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"
        total_users = 60
        user_ids = [f"op-{idx:03d}" for idx in range(1, total_users + 1)]
        start_barrier = threading.Barrier(total_users)

        def _worker(uid: str) -> dict[str, object]:
            headers = {"X-Client-Id": uid}
            with httpx.Client(timeout=90.0) as client:
                # 60 路齐发，真实考验 TCP 监听队列、SQLite 并发读写与无锁工具执行
                start_barrier.wait(timeout=15.0)
                r1 = client.post(
                    f"{base}/api/ai/chat",
                    headers=headers,
                    json={
                        "task_id": f"tsk-{uid}-read",
                        "message": f"[{uid}] 查看平台运行状态与模型台账",
                        "context": {"point_id": "P001", "domain": "renewable"},
                    },
                )
                assert r1.status_code == 200, f"{uid} read failed: {r1.status_code} {r1.text}"
                j1 = r1.json()
                assert j1["client_id"] == uid
                assert "平台运行状态与模型台账" in j1["reply"]

                r2 = client.post(
                    f"{base}/api/ai/chat",
                    headers=headers,
                    json={
                        "session_id": j1["session_id"],
                        "task_id": f"tsk-{uid}-write",
                        "message": f"[{uid}] 触发 P001 日前预测",
                        "context": {"point_id": "P001", "domain": "renewable"},
                    },
                )
                assert r2.status_code == 200, f"{uid} write req failed: {r2.status_code} {r2.text}"
                j2 = r2.json()
                assert j2["client_id"] == uid
                assert len(j2["pending_approvals"]) == 1

                r_hist = client.get(f"{base}/api/ai/history", headers=headers)
                assert r_hist.status_code == 200
                tids = {it["task_id"] for it in r_hist.json()["items"]}
                assert tids == {f"tsk-{uid}-read", f"tsk-{uid}-write"}, f"{uid} history mismatch: {tids}"
                return {
                    "uid": uid,
                    "session_id": j1["session_id"],
                    "approval_id": j2["pending_approvals"][0]["approval_id"],
                }

        with ThreadPoolExecutor(max_workers=total_users) as pool:
            results = list(pool.map(_worker, user_ids))

        assert len(results) == total_users
        assert len({r["session_id"] for r in results}) == total_users
        assert len({r["approval_id"] for r in results}) == total_users
        by_uid = {str(r["uid"]): r for r in results}

        # 1. 并发校验：10 人清空各自历史 + 10 人试图跨用户越权审批（全部应被拒）+ 10 人自行拒绝审批
        def _clear_one(uid: str) -> int:
            with httpx.Client(timeout=30.0) as c:
                r = c.post(f"{base}/api/ai/history/clear", headers={"X-Client-Id": uid}, json={})
                return r.status_code

        def _cross_approve(pair: tuple[str, str]) -> int:
            attacker, victim = pair
            with httpx.Client(timeout=30.0) as c:
                r = c.post(
                    f"{base}/api/ai/approve",
                    headers={"X-Client-Id": attacker},
                    json={"approval_id": by_uid[victim]["approval_id"], "approved": True},
                )
                return r.status_code

        with ThreadPoolExecutor(max_workers=20) as pool:
            clr_codes = list(pool.map(_clear_one, user_ids[:10]))
            cross_codes = list(pool.map(_cross_approve, [(user_ids[i], user_ids[i + 20]) for i in range(10)]))

        assert all(code == 200 for code in clr_codes)
        assert all(code == 400 for code in cross_codes)

        # 2. 验证前 10 人已清空，其余 50 人历史 100% 完好无损
        with httpx.Client(timeout=30.0) as client:
            for uid in user_ids[:10]:
                assert client.get(f"{base}/api/ai/history", headers={"X-Client-Id": uid}).json()["items"] == []
            for uid in user_ids[10:]:
                items = client.get(f"{base}/api/ai/history", headers={"X-Client-Id": uid}).json()["items"]
                assert {it["task_id"] for it in items} == {f"tsk-{uid}-read", f"tsk-{uid}-write"}

            # 3. 核验运行态势接口与独立 WAL 物理分库落盘
            r_stats = client.get(f"{base}/api/ai/stats")
            assert r_stats.status_code == 200
            st = r_stats.json()
            assert st["max_sessions"] >= 512
            assert st["active_sessions"] >= 60
            assert st["pending_approvals"] == 60
            assert st["history_store"] == "sqlite_wal_isolated"
            assert Path(st["history_db_path"]).is_file()
            assert st["persisted_clients"] == 50
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_ai_harness()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_ai_50_concurrent_deepseek_multistep_and_steer_isolation(tmp_path: Path, monkeypatch) -> None:
    """50 人同时并行 DeepSeek 多步推理压测：10 路实时插入 steer、10 路实时 cancel、30 路完整收口，零串话零互锁。"""
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_ai_50deepseek")
    httpd = svc.HighConcurrencyHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}"
        harness = svc.get_ai_harness()
        harness.save_config({"api_key": "sk-mock-50users-12345678", "model": "deepseek-chat"})

        total_users = 50
        user_ids = [f"ds-{idx:03d}" for idx in range(1, total_users + 1)]
        steer_uids = set(user_ids[:10])
        cancel_uids = set(user_ids[10:20])

        entered_events = {uid: threading.Event() for uid in (steer_uids | cancel_uids)}
        release_events = {uid: threading.Event() for uid in (steer_uids | cancel_uids)}

        def _fake_deepseek(cfg, messages, tools):
            # 从当前用户的消息中识别所属 uid，验证 50 路上下文绝无串台
            user_texts = [str(m.get("content", "")) for m in messages if m.get("role") == "user"]
            joined = "\n".join(user_texts)
            uid = ""
            for cand in user_ids:
                if f"[{cand}]" in joined:
                    uid = cand
                    break
            assert uid, f"missing uid marker in messages: {joined}"

            has_tool_result = any(m.get("role") == "tool" for m in messages)
            if not has_tool_result:
                if uid in entered_events:
                    entered_events[uid].set()
                    release_events[uid].wait(timeout=10.0)
                else:
                    time.sleep(0.05)  # 模拟上游网络延迟，验证 50 路真正并行不串行排队
                return {
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": "",
                                "tool_calls": [
                                    {
                                        "id": f"call_{uid}",
                                        "type": "function",
                                        "function": {"name": "forecast_get_system_health", "arguments": "{}"},
                                    }
                                ],
                            }
                        }
                    ]
                }

            steer_note = "STEER_OK" if f"STEER-{uid}" in joined else "NO_STEER"
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": f"DONE:{uid}:{steer_note}",
                        }
                    }
                ]
            }

        monkeypatch.setattr(harness, "_call_deepseek_api", _fake_deepseek)

        def _run_chat(uid: str) -> dict[str, object]:
            with httpx.Client(timeout=60.0) as client:
                r = client.post(
                    f"{base}/api/ai/chat",
                    headers={"X-Client-Id": uid},
                    json={"task_id": f"tsk-{uid}", "message": f"[{uid}] 执行多步状态核查"},
                )
                assert r.status_code == 200, f"{uid} chat failed: {r.text}"
                return r.json()

        t0 = time.perf_counter()
        with ThreadPoolExecutor(max_workers=total_users) as pool:
            futs = {uid: pool.submit(_run_chat, uid) for uid in user_ids}

            # 等待 10 个 steer 用户与 10 个 cancel 用户进入第 1 步推理
            for uid in steer_uids | cancel_uids:
                assert entered_events[uid].wait(timeout=15.0), f"{uid} did not enter step 1"

            # 并发注入 steer 与 cancel（均按各自 client_id 严格命中）
            def _do_control(uid: str) -> None:
                with httpx.Client(timeout=30.0) as client:
                    if uid in steer_uids:
                        r = client.post(
                            f"{base}/api/ai/steer",
                            headers={"X-Client-Id": uid},
                            json={"task_id": f"tsk-{uid}", "text": f"STEER-{uid}"},
                        )
                        assert r.status_code == 200 and r.json()["injected"] is True
                    else:
                        r = client.post(
                            f"{base}/api/ai/cancel",
                            headers={"X-Client-Id": uid},
                            json={"task_id": f"tsk-{uid}"},
                        )
                        assert r.status_code == 200 and r.json()["status"] == "cancelling"
                release_events[uid].set()

            with ThreadPoolExecutor(max_workers=20) as ctrl_pool:
                list(ctrl_pool.map(_do_control, list(steer_uids | cancel_uids)))

            outcomes = {uid: fut.result(timeout=60.0) for uid, fut in futs.items()}
        elapsed = time.perf_counter() - t0

        # 核验 50 路精准结果：零串台、零误杀
        for uid, body in outcomes.items():
            assert body["client_id"] == uid
            if uid in cancel_uids:
                assert body["status"] == "cancelled", f"{uid} expected cancelled, got {body}"
            elif uid in steer_uids:
                assert body["status"] == "done"
                assert f"DONE:{uid}:STEER_OK" in str(body["reply"])
                assert f"STEER-{uid}" in (body.get("steers") or [])
            else:
                assert body["status"] == "done"
                assert f"DONE:{uid}:NO_STEER" in str(body["reply"])
                assert (body.get("steers") or []) == []

        # 50 路并发总耗时应显著可控（绝非串行排队）
        assert elapsed < 30.0, f"50-user parallel DeepSeek took too long: {elapsed:.2f}s"
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_ai_harness()
        svc.close_mcp_bridge()
        svc.DB.close()
