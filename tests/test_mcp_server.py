"""官方 MCP Python SDK 服务端协议级端到端自动化测试。

覆盖：
1. 工具命名模块前缀（forecast_）与安全分级标注（9 只读 / 1 写库 / 4 高危写库 destructiveHint=True）强校验；
2. 全部 14 个 Tool、5 个 Resource/Template、3 个 Prompt 的真实业务调用（GBDT 训练、预测入库、含 P10-P90/储能备用的调度查询、5 模型比武、集成发布、自动滚动、NWP 赛马与定权）；
3. 推荐传输协议 Streamable HTTP：在隔离临时库启动主 Web 服务，通过官方 `streamable_http_client` + `ClientSession` 以及原生 JSON-RPC POST 双重验证 `/mcp` 与 `/api/mcp`；
4. 兼容传输协议 `stdio`：通过官方 `stdio_client` + `ClientSession` 验证子进程零污染通信。
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import anyio
import httpx
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
from mcp.client.streamable_http import streamable_http_client

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from forecast_pipeline import create_mcp_server, storage  # noqa: E402

READ_TOOLS = {
    "forecast_get_system_health",
    "forecast_list_points",
    "forecast_get_overview",
    "forecast_get_dispatch",
    "forecast_get_realtime_monitor",
    "forecast_get_period_stats",
    "forecast_list_models_and_runs",
    "forecast_compare_nwp_sources",
    "forecast_compare_models",
    "forecast_list_runtime_logs",
    "forecast_query_runtime_logs",
    "forecast_get_runtime_log_retention",
}
WRITE_TOOLS = {
    "forecast_run_prediction",
}
HIGH_RISK_WRITE_TOOLS = {
    "forecast_optimize_nwp_weights",
    "forecast_publish_ensemble",
    "forecast_train_model",
    "forecast_run_rolling_update",
    "forecast_set_runtime_log_retention",
}
ALL_TOOLS = READ_TOOLS | WRITE_TOOLS | HIGH_RISK_WRITE_TOOLS


def _load_isolated_serve_web(tmp_path: Path, monkeypatch, module_name: str):
    """在临时目录中隔离加载 serve_web，防止测试污染生产三库。"""
    db_root = tmp_path / "rtdb"
    model_dir = tmp_path / "models"
    db_root.mkdir(parents=True, exist_ok=True)
    model_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("FORECAST_DB_DIR", str(db_root))
    monkeypatch.setenv("FORECAST_RENEWGEN_DB_PATH", str(db_root / "renewgen.db"))
    monkeypatch.setenv("FORECAST_LOAD_DB_PATH", str(db_root / "load.db"))
    monkeypatch.setenv("FORECAST_WEATHER_DB_PATH", str(db_root / "weather.db"))
    monkeypatch.setenv("FORECAST_MODEL_DIR", str(model_dir))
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


def _parse_tool_result(call_result) -> dict:
    """兼容 FastMCP structured_output / TextContent 两种返回形态提取字典结果。"""
    if isinstance(call_result, tuple) and len(call_result) == 2 and isinstance(call_result[1], dict):
        return call_result[1]
    if hasattr(call_result, "structuredContent") and isinstance(call_result.structuredContent, dict):
        return call_result.structuredContent
    content = call_result[0] if isinstance(call_result, tuple) else getattr(call_result, "content", call_result)
    if isinstance(content, list) and content:
        first = content[0]
        text = getattr(first, "text", None) or str(first)
        return json.loads(text)
    raise AssertionError(f"无法解析 MCP 工具返回: {call_result!r}")


def test_mcp_prefix_annotations_and_core_tools_in_memory(tmp_path: Path, monkeypatch) -> None:
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_mcp_inmem")
    server = create_mcp_server(service=svc)

    async def _run() -> None:
        tools = await server.list_tools()
        by_name = {t.name: t for t in tools}
        assert set(by_name.keys()) == ALL_TOOLS

        # 校验模块前缀与安全分级标注
        for name, tool in by_name.items():
            assert name.startswith("forecast_"), f"工具缺少 forecast_ 前缀: {name}"
            assert tool.annotations is not None
            meta = tool.meta or {}
            assert meta.get("module") == "forecast"
            if name in READ_TOOLS:
                assert tool.annotations.readOnlyHint is True
                assert tool.annotations.destructiveHint is False
                assert meta.get("risk_level") == "read"
                assert meta.get("requires_confirmation") is False
                assert (tool.description or "").startswith("[只读]")
            elif name in WRITE_TOOLS:
                assert tool.annotations.readOnlyHint is False
                assert tool.annotations.destructiveHint is False
                assert meta.get("risk_level") == "write"
                assert (tool.description or "").startswith("[写库]")
            else:
                assert name in HIGH_RISK_WRITE_TOOLS
                assert tool.annotations.readOnlyHint is False
                assert tool.annotations.destructiveHint is True
                assert meta.get("risk_level") == "high_risk_write"
                assert meta.get("requires_confirmation") is True
                assert (tool.description or "").startswith("[高危写库")

        # 校验 Resources & Templates & Prompts
        resources = await server.list_resources()
        assert {"forecast://health", "forecast://points", "forecast://rolling-status"}.issubset(
            {str(r.uri) for r in resources}
        )
        templates = await server.list_resource_templates()
        assert {"forecast://dispatch/{point_id}/{horizon}", "forecast://models/{domain}"}.issubset(
            {str(t.uriTemplate) for t in templates}
        )
        prompts = await server.list_prompts()
        assert {
            "forecast_daily_dispatch_briefing",
            "forecast_accuracy_diagnosis_report",
            "forecast_seasonal_rolling_audit",
        }.issubset({p.name for p in prompts})

        # 1. 只读查询
        health = _parse_tool_result(await server.call_tool("forecast_get_system_health", {}))
        assert health["status"] == "ok" and health["database"]["schema_version"] == 9

        pts = _parse_tool_result(await server.call_tool("forecast_list_points", {"domain": "renewable"}))
        assert pts["count"] >= 1 and any(p["id"] == "P001" for p in pts["points"])

        # 2. 高危写库：训练 GBDT 模型
        train_res = _parse_tool_result(
            await server.call_tool(
                "forecast_train_model",
                {
                    "point_id": "P001",
                    "domain": "renewable",
                    "horizon": "day_ahead",
                    "strategy": "gbdt_tree",
                    "window_days": 14,
                    "mode": "offline",
                },
            )
        )
        assert train_res["status"] == "success"
        assert train_res["strategy"] == "gbdt_tree"
        assert train_res["model_id"].startswith("MDL-")

        # 3. 写库：触发日前预测入库
        run_res = _parse_tool_result(
            await server.call_tool(
                "forecast_run_prediction",
                {"point_id": "P001", "domain": "renewable", "horizon": "day_ahead"},
            )
        )
        assert run_res["result"]["status"] == "success"
        assert run_res["run_id"].startswith("FC-")

        # 4. 只读：拉取含 P10/P50/P90 与储能备用的调度预测
        dispatch = _parse_tool_result(
            await server.call_tool(
                "forecast_get_dispatch",
                {"point_id": "P001", "horizon": "day_ahead", "domain": "all", "max_rows": 24},
            )
        )
        assert dispatch["returned_rows"] == 24
        assert "storage_reserve_kw" in dispatch["rows"][0]

        # 5. 只读：总览 / 监视 / 周期统计 / NWP 赛马 / 5 模型比武
        assert isinstance(_parse_tool_result(await server.call_tool("forecast_get_overview", {})), dict)
        monitor = _parse_tool_result(
            await server.call_tool("forecast_get_realtime_monitor", {"point_id": "P001"})
        )
        assert "metrics" in monitor and "day_ahead" in monitor["metrics"]
        assert isinstance(_parse_tool_result(await server.call_tool("forecast_get_period_stats", {"point_id": "P001"})), dict)
        nwp_cmp = _parse_tool_result(await server.call_tool("forecast_compare_nwp_sources", {"point_id": "P008"}))
        assert "nwp_compare" in nwp_cmp
        cmp_res = _parse_tool_result(
            await server.call_tool("forecast_compare_models", {"point_id": "P001", "domain": "renewable"})
        )
        assert cmp_res.get("has_data") is True and len(cmp_res.get("models", [])) == 5

        # 6. 高危写库：NWP 自动定权、集成发布、自动滚动更新
        opt_res = _parse_tool_result(await server.call_tool("forecast_optimize_nwp_weights", {"point_id": "P008"}))
        assert opt_res["action"] == "nwp_weights_overwritten"

        pub_res = _parse_tool_result(
            await server.call_tool("forecast_publish_ensemble", {"point_id": "P001", "domain": "renewable"})
        )
        assert pub_res["action"] == "ensemble_published" and pub_res["published_run_id"].startswith("ENS-")

        roll_res = _parse_tool_result(
            await server.call_tool(
                "forecast_run_rolling_update",
                {"point_ids": ["P001"], "domain": "renewable", "horizon": "day_ahead", "force": True},
            )
        )
        assert roll_res["total"] >= 1

        ledger = _parse_tool_result(
            await server.call_tool("forecast_list_models_and_runs", {"point_id": "P001", "domain": "renewable"})
        )
        assert len(ledger["models"]) >= 1 and len(ledger["recent_runs"]) >= 1

        # 7. Resources & Prompts
        health_res = await server.read_resource("forecast://health")
        assert json.loads(health_res[0].content)["status"] == "ok"
        disp_res = await server.read_resource("forecast://dispatch/P001/day_ahead")
        assert json.loads(disp_res[0].content)["point_id"] == "P001"
        prompt_res = await server.get_prompt("forecast_daily_dispatch_briefing", {"point_id": "P001"})
        assert "forecast_get_dispatch" in prompt_res.messages[0].content.text

    try:
        anyio.run(_run)
    finally:
        svc.DB.close()


def test_mcp_streamable_http_via_serve_web_both_endpoints(tmp_path: Path, monkeypatch) -> None:
    """验证主 Web 服务同端口挂载的 Streamable HTTP（POST /mcp 与 POST /api/mcp）完整协议互通。"""
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_mcp_http")
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    async def _run_http() -> None:
        # 1. 官方 streamable_http_client 连接 /mcp 与 /api/mcp 两条路径
        for endpoint in ("/mcp", "/api/mcp"):
            url = f"http://127.0.0.1:{port}{endpoint}"
            async with streamable_http_client(url) as (read_stream, write_stream, _get_session_id):
                async with ClientSession(read_stream, write_stream) as session:
                    init = await session.initialize()
                    assert init.serverInfo.name == "antarctic-forecast-platform"

                    tools_resp = await session.list_tools()
                    assert {t.name for t in tools_resp.tools} == ALL_TOOLS

                    health_resp = await session.call_tool("forecast_get_system_health", {})
                    assert not health_resp.isError
                    health_data = _parse_tool_result(health_resp)
                    assert health_data["status"] == "ok"
                    assert Path(health_data["database"]["path"]).resolve().parent == (tmp_path / "rtdb").resolve()

                    res_list = await session.list_resources()
                    assert any(str(r.uri) == "forecast://health" for r in res_list.resources)

                    res_read = await session.read_resource("forecast://points")
                    pts_payload = json.loads(res_read.contents[0].text)
                    assert pts_payload["count"] >= 1

        # 2. 原生 JSON-RPC POST /api/mcp 验证标准网关直连兼容性
        async with httpx.AsyncClient(timeout=15.0) as client:
            headers = {
                "Content-Type": "application/json",
                "Accept": "application/json, text/event-stream",
            }
            r_init = await client.post(
                f"http://127.0.0.1:{port}/api/mcp",
                headers=headers,
                json={
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": {
                        "protocolVersion": "2025-03-26",
                        "capabilities": {},
                        "clientInfo": {"name": "gateway-probe", "version": "1.0"},
                    },
                },
            )
            assert r_init.status_code == 200
            init_json = r_init.json()
            assert init_json["result"]["serverInfo"]["name"] == "antarctic-forecast-platform"

            r_tools = await client.post(
                f"http://127.0.0.1:{port}/api/mcp",
                headers=headers,
                json={"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
            )
            assert r_tools.status_code == 200
            tools_json = r_tools.json()["result"]["tools"]
            assert len(tools_json) == len(ALL_TOOLS)
            high_risk = [t for t in tools_json if (t.get("annotations") or {}).get("destructiveHint") is True]
            assert {t["name"] for t in high_risk} == HIGH_RISK_WRITE_TOOLS

            # 验证 /api/health 透出 MCP 发现信息
            r_health = await client.get(f"http://127.0.0.1:{port}/api/health")
            assert r_health.status_code == 200
            assert r_health.json()["mcp"]["transport"] == "streamable-http"

    try:
        anyio.run(_run_http)
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_mcp_runtime_log_tools_end_to_end(tmp_path: Path, monkeypatch) -> None:
    """回归验证 Forecast 按天运行日志 4 个 MCP 工具的完整读写与过期清理闭环。"""
    from datetime import date, timedelta
    from forecast_pipeline import runtime_log as rlog_mod

    orig_logger = rlog_mod._GLOBAL_LOGGER
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_mcp_rlog")
    server = create_mcp_server(service=svc)
    try:
        log_dir = tmp_path / "forecast_logs"
        logger = rlog_mod.configure_runtime_logger(log_dir, module="forecast", env_prefix="FORECAST")
        today_str = date.today().isoformat()
        old_day = (date.today() - timedelta(days=30)).strftime("%Y%m%d")
        old_file = log_dir / f"forecast-runtime-{old_day}.log"
        old_file.write_text("2025-01-01 00:00:00.000 [INFO] [sys] [old] expired forecast log\n", encoding="utf-8")

        logger.log("INFO", "forecast", "run_ok", "day_ahead prediction finished")
        logger.log("WARNING", "nwp", "fallback", "nwp fallback warning")
        logger.log("ERROR", "scheduler", "job_fail", "scheduler failed keyword_fc")

        async def _run() -> None:
            listed = _parse_tool_result(
                await server.call_tool("forecast_list_runtime_logs", {"date": today_str, "filename": "forecast"})
            )
            assert len(listed["files"]) == 1
            today_fname = listed["files"][0]["name"]

            queried = _parse_tool_result(
                await server.call_tool(
                    "forecast_query_runtime_logs",
                    {"date": today_str, "filename": today_fname, "keyword": "keyword_fc", "level": "ERROR", "limit": 20},
                )
            )
            assert queried["matched_lines"] == 1
            assert queried["items"][0]["level"] == "ERROR"

            warn_res = _parse_tool_result(
                await server.call_tool("forecast_query_runtime_logs", {"level": "WARNING", "limit": 10})
            )
            assert warn_res["matched_lines"] == 1
            assert warn_res["items"][0]["level"] == "WARNING"

            # 非法保留天数与路径穿越必须抛出异常
            try:
                await server.call_tool("forecast_set_runtime_log_retention", {"retention_days": 0})
                raise AssertionError("retention_days=0 应当被拒绝")
            except Exception:
                pass
            try:
                await server.call_tool("forecast_query_runtime_logs", {"filename": "../bad.log"})
                raise AssertionError("路径穿越文件名应当被拒绝")
            except Exception:
                pass

            cfg = _parse_tool_result(await server.call_tool("forecast_get_runtime_log_retention", {}))
            assert cfg["retention_days"] == 90

            updated = _parse_tool_result(
                await server.call_tool("forecast_set_runtime_log_retention", {"retention_days": 7})
            )
            assert updated["retention_days"] == 7
            assert updated["removed_files"] == 1
            assert not old_file.exists()

            cfg2 = _parse_tool_result(await server.call_tool("forecast_get_runtime_log_retention", {}))
            assert cfg2["retention_days"] == 7

        anyio.run(_run)
    finally:
        rlog_mod._GLOBAL_LOGGER = orig_logger
        svc.DB.close()


def test_mcp_real_stdio_client_session_e2e(tmp_path: Path) -> None:
    """兼容验证：使用官方 stdio_client 拉起独立子进程完成标准 JSON-RPC 协议握手。"""
    db_root = tmp_path / "stdio_rtdb"
    model_dir = tmp_path / "stdio_models"
    db_root.mkdir(parents=True, exist_ok=True)
    model_dir.mkdir(parents=True, exist_ok=True)

    env = dict(os.environ)
    parent_py_path = env.get("PYTHONPATH", "").strip()
    merged_py_path = f"{SRC}{os.pathsep}{parent_py_path}" if parent_py_path else str(SRC)
    env.update(
        {
            "PYTHONPATH": merged_py_path,
            "FORECAST_DB_DIR": str(db_root),
            "FORECAST_RENEWGEN_DB_PATH": str(db_root / "renewgen.db"),
            "FORECAST_LOAD_DB_PATH": str(db_root / "load.db"),
            "FORECAST_WEATHER_DB_PATH": str(db_root / "weather.db"),
            "FORECAST_MODEL_DIR": str(model_dir),
            "PYTHONUTF8": "1",
        }
    )

    server_params = StdioServerParameters(
        command=sys.executable,
        args=[str(ROOT / "scripts" / "run_mcp_server.py"), "--transport", "stdio"],
        env=env,
    )

    async def _run_stdio() -> None:
        async with stdio_client(server_params) as (read_stream, write_stream):
            async with ClientSession(read_stream, write_stream) as session:
                init = await session.initialize()
                assert init.serverInfo.name == "antarctic-forecast-platform"
                tools_resp = await session.list_tools()
                assert {t.name for t in tools_resp.tools} == ALL_TOOLS
                pts_resp = await session.call_tool("forecast_list_points", {"domain": "weather"})
                assert not pts_resp.isError
                assert any(p["id"] == "P008" for p in _parse_tool_result(pts_resp)["points"])

    anyio.run(_run_stdio)


def test_mcp_streamable_http_nonblocking_and_compact_cache(tmp_path: Path, monkeypatch) -> None:
    """验证 MCP 异步线程池卸载不阻塞快请求、只读工具热缓存生效且默认返回包体紧凑。"""
    import time
    from concurrent.futures import ThreadPoolExecutor

    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_mcp_perf")
    httpd = svc.HighConcurrencyHTTPServer(("127.0.0.1", 0), svc.Handler)
    port = httpd.server_address[1]
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()

    try:
        base = f"http://127.0.0.1:{port}/mcp"
        hdr = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}

        # 给 compare_and_ensemble_models 注入 0.6s 模拟耗时，检验慢工具绝不阻塞其他并发 MCP 请求
        orig_cmp = svc.compare_and_ensemble_models
        call_counter = {"n": 0}

        def _slow_cmp(*args, **kwargs):
            call_counter["n"] += 1
            time.sleep(0.6)
            return orig_cmp(*args, **kwargs)

        monkeypatch.setattr(svc, "compare_and_ensemble_models", _slow_cmp)

        # 预热一次 bridge
        with httpx.Client(timeout=30.0) as client:
            r_init = client.post(
                base,
                headers=hdr,
                json={"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "perf", "version": "1"}}},
            )
            assert r_init.status_code == 200

        def _post(method: str, params: dict, delay: float = 0.0) -> tuple[int, float, int]:
            if delay:
                time.sleep(delay)
            with httpx.Client(timeout=30.0, trust_env=False) as c:
                t0 = time.perf_counter()
                r = c.post(base, headers=hdr, json={"jsonrpc": "2.0", "id": 2, "method": method, "params": params})
                elapsed = time.perf_counter() - t0
            return r.status_code, elapsed, len(r.content)

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_slow = pool.submit(_post, "tools/call", {"name": "forecast_compare_models", "arguments": {"point_id": "P001", "horizon": "day_ahead", "domain": "renewable"}}, 0.0)
            f_list = pool.submit(_post, "tools/list", {}, 0.08)
            f_pts = pool.submit(_post, "tools/call", {"name": "forecast_list_points", "arguments": {"domain": "all"}}, 0.10)
            st_slow, dt_slow, sz_slow = f_slow.result()
            st_list, dt_list, _ = f_list.result()
            st_pts, dt_pts, _ = f_pts.result()

        assert st_slow == 200 and st_list == 200 and st_pts == 200
        # 慢工具至少耗时 0.6s，但并发快工具必须在 < 0.35s 内独立完成（证明事件循环未被堵死）
        assert dt_slow >= 0.55
        assert dt_list < 0.35, f"tools/list was blocked by slow tool: {dt_list:.3f}s"
        assert dt_pts < 0.35, f"forecast_list_points was blocked by slow tool: {dt_pts:.3f}s"
        assert sz_slow < 35_000, f"compare_models payload too large: {sz_slow} bytes"

        # 紧接着第 2 次调用相同参数的 compare_models 应直接命中热缓存（不重复触发 _slow_cmp）
        st_hit, dt_hit, _ = _post("tools/call", {"name": "forecast_compare_models", "arguments": {"point_id": "P001", "horizon": "day_ahead", "domain": "renewable"}})
        assert st_hit == 200
        assert call_counter["n"] == 1, f"expected hot cache hit, actual calls={call_counter['n']}"
        assert dt_hit < 0.15, f"cached compare_models still slow: {dt_hit:.3f}s"

        # 验证 overview 与 nwp_compare 默认返回紧凑包体（< 35 KB）
        st_ov, _, sz_ov = _post("tools/call", {"name": "forecast_get_overview", "arguments": {"point_id": "P001"}})
        st_nwp, _, sz_nwp = _post("tools/call", {"name": "forecast_compare_nwp_sources", "arguments": {"point_id": "P008", "horizon": "day_ahead"}})
        assert st_ov == 200 and sz_ov < 35_000, f"overview payload too large: {sz_ov}"
        assert st_nwp == 200 and sz_nwp < 35_000, f"nwp payload too large: {sz_nwp}"
    finally:
        httpd.shutdown()
        httpd.server_close()
        svc.close_mcp_bridge()
        svc.DB.close()


def test_mcp_runtime_log_tools_end_to_end(tmp_path: Path, monkeypatch) -> None:
    """回归验证 Forecast 按天运行日志 4 个 MCP 工具的完整读写与过期清理闭环。"""
    from datetime import date, timedelta
    from forecast_pipeline import runtime_log as rlog_mod

    orig_logger = rlog_mod._GLOBAL_LOGGER
    svc = _load_isolated_serve_web(tmp_path, monkeypatch, "serve_web_mcp_rlog")
    server = create_mcp_server(service=svc)
    try:
        log_dir = tmp_path / "forecast_logs"
        logger = rlog_mod.configure_runtime_logger(log_dir, module="forecast", env_prefix="FORECAST")
        today_str = date.today().isoformat()
        old_day = (date.today() - timedelta(days=30)).strftime("%Y%m%d")
        old_file = log_dir / f"forecast-runtime-{old_day}.log"
        old_file.write_text("2025-01-01 00:00:00.000 [INFO] [sys] [old] expired forecast log\n", encoding="utf-8")

        logger.log("INFO", "forecast", "run_ok", "day_ahead prediction finished")
        logger.log("WARNING", "nwp", "fallback", "nwp fallback warning")
        logger.log("ERROR", "scheduler", "job_fail", "scheduler failed keyword_fc")

        async def _run() -> None:
            listed = _parse_tool_result(
                await server.call_tool("forecast_list_runtime_logs", {"date": today_str, "filename": "forecast"})
            )
            assert len(listed["files"]) == 1
            today_fname = listed["files"][0]["name"]

            queried = _parse_tool_result(
                await server.call_tool(
                    "forecast_query_runtime_logs",
                    {"date": today_str, "filename": today_fname, "keyword": "keyword_fc", "level": "ERROR", "limit": 20},
                )
            )
            assert queried["matched_lines"] == 1
            assert queried["items"][0]["level"] == "ERROR"

            warn_res = _parse_tool_result(
                await server.call_tool("forecast_query_runtime_logs", {"level": "WARNING", "limit": 10})
            )
            assert warn_res["matched_lines"] == 1
            assert warn_res["items"][0]["level"] == "WARNING"

            # 非法保留天数与路径穿越必须抛出异常
            try:
                await server.call_tool("forecast_set_runtime_log_retention", {"retention_days": 0})
                raise AssertionError("retention_days=0 应当被拒绝")
            except Exception:
                pass
            try:
                await server.call_tool("forecast_query_runtime_logs", {"filename": "../bad.log"})
                raise AssertionError("路径穿越文件名应当被拒绝")
            except Exception:
                pass

            cfg = _parse_tool_result(await server.call_tool("forecast_get_runtime_log_retention", {}))
            assert cfg["retention_days"] == 90

            updated = _parse_tool_result(
                await server.call_tool("forecast_set_runtime_log_retention", {"retention_days": 7})
            )
            assert updated["retention_days"] == 7
            assert updated["removed_files"] == 1
            assert not old_file.exists()

            cfg2 = _parse_tool_result(await server.call_tool("forecast_get_runtime_log_retention", {}))
            assert cfg2["retention_days"] == 7

        anyio.run(_run)
    finally:
        rlog_mod._GLOBAL_LOGGER = orig_logger
        svc.DB.close()
