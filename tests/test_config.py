"""验证跨模块统一格式配置 forecast_pipeline.config 及全部入口程序的五项共性参数覆盖逻辑。"""

from __future__ import annotations

import argparse
import importlib.util
import json
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import config, device_catalog, storage  # noqa: E402


@pytest.fixture(autouse=True)
def _restore_default_config():
    """每个用例结束后还原默认配置，避免污染其它测试。"""
    config.reset_config(use_env=False)
    yield
    config.reset_config()


def test_default_config_and_derived_paths() -> None:
    """未指定参数时默认使用 config.py 中的 WORKSPACE/RUNTIME/SCENE/HOST/PORT，并正确派生全部路径。"""
    cfg = config.get_config()
    expected_ws = (ROOT / config.WORKSPACE).resolve()
    assert cfg.workspace == expected_ws
    assert cfg.runtime == config.RUNTIME
    assert cfg.scene == config.SCENE
    assert cfg.host == config.HOST
    assert cfg.port == config.PORT
    assert cfg.ports_dict == config.PORTS
    assert cfg.get_port("web") == config.PORTS["web"]
    assert cfg.get_port("mcp") == config.PORTS["mcp"]
    assert cfg.overridden is False
    assert cfg.path_overridden is False

    expected_scene_dir = expected_ws / config.SCENE / config.RUNTIME
    assert cfg.scene_dir == expected_scene_dir
    assert cfg.runtime_dir == expected_scene_dir
    assert cfg.scene_root_dir == expected_ws / config.SCENE
    assert cfg.samp_define_candidates == (
        expected_scene_dir / "sqldb" / "samp" / "samp_define.db",
        expected_ws / config.SCENE / "samp" / "samp_define.db",
        expected_ws / "samp" / "samp_define.db",
    )
    assert cfg.forecast_db_dir == expected_scene_dir / "sqldb" / "forecast"
    assert cfg.renewgen_db_path == cfg.forecast_db_dir / "renewgen.db"
    assert cfg.load_db_path == cfg.forecast_db_dir / "load.db"
    assert cfg.weather_db_path == cfg.forecast_db_dir / "weather.db"
    assert cfg.devices_db_path == expected_scene_dir / "sqldb" / "model" / "devices.db"
    assert storage.DEFAULT_RENEWGEN_DB_PATH == cfg.renewgen_db_path
    assert storage.DEFAULT_LOAD_DB_PATH == cfg.load_db_path
    assert storage.DEFAULT_WEATHER_DB_PATH == cfg.weather_db_path
    assert device_catalog.DEFAULT_DEVICES_DB_PATH == cfg.devices_db_path


def test_override_runtime_scene_host_port_and_empty_layers(tmp_path: Path) -> None:
    """验证五项参数独立/组合覆盖、显式空串跳过 runtime/scene 层，以及仓储与设备目录实时联动。"""
    ws = tmp_path / "workspace"

    # 1) 仅覆盖 host/port 及多服务端口：path_overridden 保持 False
    cfg_srv = config.configure(host="0.0.0.0", port=19001, service="mcp", use_env=False)
    assert cfg_srv.host == "0.0.0.0"
    assert cfg_srv.port == 19001
    assert cfg_srv.get_port("mcp") == 19001
    assert cfg_srv.get_port("web") == config.PORTS["web"]
    assert cfg_srv.overridden is True
    assert cfg_srv.path_overridden is False

    # 1b) 批量指定多服务端口映射
    cfg_multi = config.configure(ports={"web": 19100, "mcp": 19101, "worker": 19102}, use_env=False)
    assert cfg_multi.get_port("web") == 19100
    assert cfg_multi.get_port("mcp") == 19101
    assert cfg_multi.get_port("worker") == 19102
    assert config.get_ports()["worker"] == 19102

    # 2) 仅覆盖 runtime 与 scene：workspace 回退默认
    cfg_sim = config.configure(runtime="simulation", scene="taishan", use_env=False)
    assert cfg_sim.workspace == (ROOT / config.WORKSPACE).resolve()
    assert cfg_sim.runtime == "simulation"
    assert cfg_sim.scene == "taishan"
    assert cfg_sim.path_overridden is True
    assert storage.DEFAULT_DB_DIR == cfg_sim.workspace / "taishan" / "simulation" / "sqldb" / "forecast"

    # 3) 显式传入空串跳过 runtime 层（适配无运行态分层的模块或平铺目录）
    cfg_flat = config.configure(workspace=ws, runtime="", scene="zhongshan", use_env=False)
    assert cfg_flat.runtime == ""
    assert cfg_flat.scene_dir == ws / "zhongshan"
    db = storage.ForecastDB()
    assert db.renewgen_path == ws / "zhongshan" / "sqldb" / "forecast" / "renewgen.db"
    assert db.load_path == ws / "zhongshan" / "sqldb" / "forecast" / "load.db"
    assert db.weather_path == ws / "zhongshan" / "sqldb" / "forecast" / "weather.db"

    dev_missing = device_catalog.load_model_devices()
    assert dev_missing["status"] == "missing"
    assert dev_missing["model_name"] == "zhongshan"
    assert Path(str(dev_missing["db_path"])) == ws / "zhongshan" / "sqldb" / "model" / "devices.db"

    # 4) 验证 SAMP 定义库在 <workspace>/<scene>/<runtime>/sqldb/samp/samp_define.db 自动发现
    config.configure(workspace=ws, runtime="simulation", scene="zhongshan", use_env=False)
    samp_path = ws / "zhongshan" / "simulation" / "sqldb" / "samp" / "samp_define.db"
    samp_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(samp_path)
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
                samp_time INTEGER NOT NULL,
                enabled INTEGER NOT NULL
            )"""
        )
        conn.execute(
            """INSERT INTO samp_define
               (samp_name, source_database, source_table, target_dir, target_name, field_name, samp_time, enabled)
               VALUES ('SAMP_ZS_01', 'renewgen.db', 'renewgen_measurements', 'hist', 'zs', 'pv_power_kw', 60, 1)"""
        )
        conn.commit()
    finally:
        conn.close()

    samp_res = device_catalog.load_samp_points()
    assert samp_res["status"] == "ok"
    assert Path(str(samp_res["db_path"])) == samp_path
    assert samp_res["points"][0]["samp_point_id"] == "SAMP_ZS_01"


def test_env_priority_and_validation(monkeypatch, tmp_path: Path) -> None:
    """验证环境变量优先级（显式参数 > 环境变量 > 默认值）及路径穿越/非法端口校验。"""
    env_ws = tmp_path / "env_ws"
    monkeypatch.setenv("FORECAST_WORKSPACE", str(env_ws))
    monkeypatch.setenv("FORECAST_RUNTIME", "simulation")
    monkeypatch.setenv("FORECAST_SCENE", "kunlun")
    monkeypatch.setenv("FORECAST_HOST", "0.0.0.0")
    monkeypatch.setenv("FORECAST_PORT", "19999")
    monkeypatch.setenv("FORECAST_MCP_PORT", "19998")

    cfg_env = config.resolve_config()
    assert cfg_env.workspace == env_ws
    assert cfg_env.runtime == "simulation"
    assert cfg_env.scene == "kunlun"
    assert cfg_env.host == "0.0.0.0"
    assert cfg_env.port == 19999
    assert cfg_env.get_port("mcp") == 19998

    # 显式参数覆盖环境变量（含子服务端口）
    cfg_cli = config.resolve_config(runtime="realtime", port=18888, service="mcp")
    assert cfg_cli.workspace == env_ws
    assert cfg_cli.runtime == "realtime"
    assert cfg_cli.scene == "kunlun"
    assert cfg_cli.port == 18888
    assert cfg_cli.get_port("mcp") == 18888

    # 路径穿越与非法端口校验
    with pytest.raises(ValueError):
        config.normalize_subpath("../escape", field_name="scene")
    with pytest.raises(ValueError):
        config.normalize_subpath("/abs/path", field_name="runtime")
    with pytest.raises(ValueError):
        config.normalize_port(0)
    with pytest.raises(ValueError):
        config.normalize_port(70000)
    with pytest.raises(ValueError):
        config.normalize_port(True)

    # CLI 别名解析（兼容各模块既有参数名）
    parser = argparse.ArgumentParser()
    config.add_config_arguments(parser)
    args = parser.parse_args(
        ["--workspace-root", str(env_ws), "--runtime-name", "realtime", "--scenario", "greatwall", "--host", "127.0.0.1", "--port", "18777"]
    )
    applied = config.apply_cli_config(args)
    assert applied.workspace == env_ws
    assert applied.runtime == "realtime"
    assert applied.scene == "greatwall"
    assert applied.host == "127.0.0.1"
    assert applied.port == 18777


@pytest.mark.parametrize(
    "script_rel",
    [
        "scripts/serve_web.py",
        "scripts/init_forecast_db.py",
        "scripts/run_mcp_server.py",
        "scripts/train_model.py",
        "scripts/demo.py",
        "scripts/benchmark_model.py",
        "scripts/build_manual.py",
    ],
)
def test_all_entrypoints_expose_unified_cli_options(script_rel: str) -> None:
    """所有入口脚本均必须声明 --workspace / --runtime / --scene / --host / --port 参数。"""
    if script_rel == "scripts/run_mcp_server.py" and importlib.util.find_spec("mcp") is None:
        pytest.skip("当前 Python 环境未安装 mcp 依赖")
    proc = subprocess.run(
        [sys.executable, str(ROOT / script_rel), "--help"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=30,
    )
    assert proc.returncode == 0, proc.stderr
    for flag in ("--workspace", "--runtime", "--scene", "--host", "--port"):
        assert flag in proc.stdout


def test_init_db_and_train_model_cli_use_specified_runtime_and_scene(tmp_path: Path) -> None:
    """验证 init_forecast_db.py 与 train_model.py 按 CLI 指定的 workspace/scene/runtime 独立建库与训练。"""
    ws = tmp_path / "custom_ws"
    runtime = "simulation"
    scene = "custom_station"
    expected_dir = ws / scene / runtime / "sqldb" / "forecast"

    init_proc = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "init_forecast_db.py"),
            "--workspace",
            str(ws),
            "--runtime",
            runtime,
            "--scene",
            scene,
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    assert init_proc.returncode == 0, init_proc.stderr
    assert (expected_dir / "renewgen.db").is_file()
    assert (expected_dir / "load.db").is_file()
    assert (expected_dir / "weather.db").is_file()

    train_proc = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "train_model.py"),
            "--workspace",
            str(ws),
            "--runtime",
            runtime,
            "--scene",
            scene,
            "--point",
            "P001",
            "--kind",
            "weather",
            "--horizon",
            "day_ahead",
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=60,
    )
    assert train_proc.returncode == 0, train_proc.stderr
    payload = json.loads(train_proc.stdout)
    assert payload.get("status") in {"success", "completed", "ok"} or "model_id" in payload or "results" in payload


def _pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def test_serve_web_cli_respects_all_five_common_options(tmp_path: Path) -> None:
    """验证 serve_web.py 通过五项共性参数启动后严格绑定目录与端口并在 /api/health 返回。"""
    ws = tmp_path / "web_ws"
    runtime = "simulation"
    scene = "web_scene"
    port = _pick_free_port()
    proc = subprocess.Popen(
        [
            sys.executable,
            "-u",
            str(ROOT / "scripts" / "serve_web.py"),
            "--workspace",
            str(ws),
            "--runtime",
            runtime,
            "--scene",
            scene,
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
        ],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        health: dict | None = None
        deadline = time.time() + 25.0
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2) as resp:
                    if resp.status == 200:
                        health = json.loads(resp.read().decode("utf-8"))
                        break
            except Exception:
                time.sleep(0.3)

        assert health is not None, f"serve_web 启动失败: rc={proc.poll()}, stderr={proc.stderr.read() if proc.stderr else ''}"
        assert health["workspace"] == str(ws)
        assert health["runtime"] == runtime
        assert health["scene"] == scene
        assert health["host"] == "127.0.0.1"
        assert health["port"] == port
        assert health["ports"]["web"] == port
        assert health["ports"]["mcp"] == config.PORTS["mcp"]
        expected_renew = ws / scene / runtime / "sqldb" / "forecast" / "renewgen.db"
        assert Path(health["path"]) == expected_renew
        assert expected_renew.is_file()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def test_dynamic_getters_track_constants_and_env_when_not_overridden(monkeypatch, tmp_path: Path) -> None:
    """未通过 configure() 锁定覆盖时，各 getter 动态读取最新模块常量与环境变量；锁定后保持覆盖值。"""
    # 1) 动态修改模块常量（无需重新调用 configure）
    custom_ws = tmp_path / "dyn_ws"
    monkeypatch.setattr(config, "WORKSPACE", str(custom_ws))
    monkeypatch.setattr(config, "RUNTIME", "simulation")
    monkeypatch.setattr(config, "SCENE", "dyn_scene")
    monkeypatch.setattr(config, "HOST", "0.0.0.0")
    monkeypatch.setattr(config, "PORT", 19111)
    monkeypatch.setattr(config, "PORTS", {"web": 19111, "mcp": 19112})

    assert config.get_workspace() == custom_ws
    assert config.get_runtime() == "simulation"
    assert config.get_scene() == "dyn_scene"
    assert config.get_host() == "0.0.0.0"
    assert config.get_port() == 19111
    assert config.get_port("web") == 19111
    assert config.get_port("mcp") == 19112
    assert config.get_ports() == {"web": 19111, "mcp": 19112}
    assert config.get_scene_dir() == custom_ws / "dyn_scene" / "simulation"

    # 2) 动态环境变量覆盖常量
    env_ws = tmp_path / "env_dyn_ws"
    monkeypatch.setenv("FORECAST_WORKSPACE", str(env_ws))
    monkeypatch.setenv("FORECAST_RUNTIME", "realtime")
    monkeypatch.setenv("FORECAST_SCENE", "env_scene")
    monkeypatch.setenv("FORECAST_HOST", "127.0.0.2")
    monkeypatch.setenv("FORECAST_PORT", "19221")
    monkeypatch.setenv("FORECAST_MCP_PORT", "19222")

    assert config.get_workspace() == env_ws
    assert config.get_runtime() == "realtime"
    assert config.get_scene() == "env_scene"
    assert config.get_host() == "127.0.0.2"
    assert config.get_port() == 19221
    assert config.get_port("mcp") == 19222
    assert config.get_ports()["mcp"] == 19222

    # 3) 通过 configure() 锁定覆盖后，应保持覆盖值而非被环境变量改写
    locked_ws = tmp_path / "locked_ws"
    config.configure(workspace=locked_ws, runtime="locked_rt", scene="locked_sc", host="127.0.0.1", port=19333, service="mcp")
    monkeypatch.setenv("FORECAST_SCENE", "should_not_override")
    monkeypatch.setenv("FORECAST_HOST", "0.0.0.0")
    monkeypatch.setenv("FORECAST_MCP_PORT", "19444")
    assert config.get_workspace() == locked_ws
    assert config.get_runtime() == "locked_rt"
    assert config.get_scene() == "locked_sc"
    assert config.get_host() == "127.0.0.1"
    assert config.get_port("mcp") == 19333


def test_mcp_factory_uses_config_defaults_and_preserves_port_zero(monkeypatch) -> None:
    """验证 create_mcp_server 默认读取 config.py 且显式传入 port=0 时原样保留 0。"""
    if importlib.util.find_spec("mcp") is None:
        pytest.skip("当前 Python 环境未安装 mcp 依赖")
    from forecast_pipeline.mcp_server import create_mcp_server

    monkeypatch.setenv("FORECAST_HOST", "0.0.0.0")
    monkeypatch.setenv("FORECAST_MCP_PORT", "19555")
    srv_default = create_mcp_server(service=object())
    try:
        assert srv_default.settings.host == "0.0.0.0"
        assert srv_default.settings.port == 19555
    finally:
        ex = getattr(srv_default, "_forecast_executor", None)
        if ex is not None:
            ex.shutdown(wait=False)

    srv_zero = create_mcp_server(service=object(), host="127.0.0.1", port=0)
    try:
        assert srv_zero.settings.host == "127.0.0.1"
        assert srv_zero.settings.port == 0
    finally:
        ex = getattr(srv_zero, "_forecast_executor", None)
        if ex is not None:
            ex.shutdown(wait=False)


def test_serve_web_cli_supports_ephemeral_port_zero(tmp_path: Path) -> None:
    """验证 serve_web.py 传入 --port 0 可绑定随机空闲端口而不抛 ValueError。"""
    import re

    ws = tmp_path / "ephemeral_ws"
    proc = subprocess.Popen(
        [
            sys.executable,
            "-u",
            str(ROOT / "scripts" / "serve_web.py"),
            "--workspace",
            str(ws),
            "--runtime",
            "simulation",
            "--scene",
            "zero_port_scene",
            "--host",
            "127.0.0.1",
            "--port",
            "0",
        ],
        cwd=ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        actual_port: int | None = None
        deadline = time.time() + 25.0
        assert proc.stdout is not None
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            line = proc.stdout.readline()
            if not line:
                time.sleep(0.1)
                continue
            m = re.search(r"Forecast HMI:\s*http://127\.0\.0\.1:(\d+)/", line)
            if m:
                actual_port = int(m.group(1))
                break

        assert actual_port is not None and actual_port > 0, (
            f"serve_web --port 0 启动失败: rc={proc.poll()}, stderr={proc.stderr.read() if proc.stderr else ''}"
        )
        with urllib.request.urlopen(f"http://127.0.0.1:{actual_port}/api/health", timeout=5) as resp:
            assert resp.status == 200
            health = json.loads(resp.read().decode("utf-8"))
        assert health["port"] == actual_port
        assert health["ports"]["web"] == actual_port
        assert health["workspace"] == str(ws)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def test_web_daemon_integration_and_stdio_mcp_never_daemonize(monkeypatch) -> None:
    """验证 serve_web.py 与 mcp_server 后台脱离接入，且 stdio MCP 绝不转后台。"""
    from unittest.mock import MagicMock

    spec = importlib.util.spec_from_file_location("_test_serve_web_daemon", ROOT / "scripts" / "serve_web.py")
    assert spec is not None and spec.loader is not None
    serve_web_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(serve_web_mod)

    # 1. serve_web.py --daemon 正常触发 _maybe_daemonize 并提前返回
    mock_web_daemon = MagicMock(return_value=(True, []))
    mock_init_db = MagicMock()
    monkeypatch.setattr(serve_web_mod, "_maybe_daemonize", mock_web_daemon)
    monkeypatch.setattr(serve_web_mod, "init_database", mock_init_db)
    serve_web_mod.main(["--daemon"])
    mock_web_daemon.assert_called_once()
    mock_init_db.assert_not_called()

    # 2. mcp_server --transport stdio 严禁调用 _maybe_daemonize；streamable-http 允许转后台
    if importlib.util.find_spec("mcp") is not None:
        from forecast_pipeline import mcp_server as mcp_mod

        fake_srv = MagicMock()
        mock_mcp_daemon = MagicMock(return_value=(True, []))
        monkeypatch.setattr(mcp_mod, "_maybe_daemonize", mock_mcp_daemon)
        monkeypatch.setattr(mcp_mod, "create_mcp_server", lambda **kw: fake_srv)

        mcp_mod.main(["--transport", "stdio", "--daemon"])
        mock_mcp_daemon.assert_not_called()
        fake_srv.run.assert_called_once_with(transport="stdio")

        mcp_mod.main(["--transport", "streamable-http", "--daemon"], daemon_script=ROOT / "scripts" / "run_mcp_server.py")
        mock_mcp_daemon.assert_called_once()
        assert mock_mcp_daemon.call_args.kwargs["script"] == ROOT / "scripts" / "run_mcp_server.py"
