"""验证统一配置模块 forecast_pipeline.config 及全部入口程序的 --workspace / --scene 参数覆盖逻辑。"""

from __future__ import annotations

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
    config.reset_config()
    yield
    config.reset_config()


def test_default_config_and_derived_paths() -> None:
    """未指定参数时默认使用 config.py 中的 WORKSPACE 与 SCENE，并正确派生全部路径。"""
    cfg = config.get_config()
    assert cfg.workspace == Path(config.WORKSPACE)
    assert cfg.scene == config.SCENE
    assert cfg.overridden is False
    assert cfg.forecast_db_dir == Path(config.WORKSPACE) / config.SCENE / "sqldb" / "forecast"
    assert cfg.renewgen_db_path == cfg.forecast_db_dir / "renewgen.db"
    assert cfg.load_db_path == cfg.forecast_db_dir / "load.db"
    assert cfg.weather_db_path == cfg.forecast_db_dir / "weather.db"
    assert cfg.devices_db_path == Path(config.WORKSPACE) / config.SCENE / "sqldb" / "model" / "devices.db"
    assert storage.DEFAULT_RENEWGEN_DB_PATH == cfg.renewgen_db_path
    assert storage.DEFAULT_LOAD_DB_PATH == cfg.load_db_path
    assert storage.DEFAULT_WEATHER_DB_PATH == cfg.weather_db_path
    assert device_catalog.DEFAULT_DEVICES_DB_PATH == cfg.devices_db_path


def test_partial_and_full_override_syncs_storage_and_catalog(tmp_path: Path) -> None:
    """指定 workspace/scene 时使用指定值，未指定项自动回退到 config.py 默认值，且自动同步仓储与设备目录。"""
    # 仅指定 scene，workspace 回退默认
    cfg_scene_only = config.configure(scene="taishan")
    assert cfg_scene_only.workspace == Path(config.WORKSPACE)
    assert cfg_scene_only.scene == "taishan"
    assert cfg_scene_only.overridden is True
    assert storage.DEFAULT_DB_DIR == Path(config.WORKSPACE) / "taishan" / "sqldb" / "forecast"

    # 仅指定 workspace，scene 回退默认
    ws_sim = tmp_path / "simulation"
    cfg_ws_only = config.configure(workspace=ws_sim)
    assert cfg_ws_only.workspace == ws_sim
    assert cfg_ws_only.scene == config.SCENE
    assert storage.DEFAULT_RENEWGEN_DB_PATH == ws_sim / config.SCENE / "sqldb" / "forecast" / "renewgen.db"

    # 同时指定 workspace 与 scene，验证 ForecastDB 与 device_catalog 均自动指向新目录
    cfg_both = config.configure(workspace=ws_sim, scene="zhongshan")
    assert cfg_both.workspace == ws_sim
    assert cfg_both.scene == "zhongshan"

    db = storage.ForecastDB()
    assert db.renewgen_path == ws_sim / "zhongshan" / "sqldb" / "forecast" / "renewgen.db"
    assert db.load_path == ws_sim / "zhongshan" / "sqldb" / "forecast" / "load.db"
    assert db.weather_path == ws_sim / "zhongshan" / "sqldb" / "forecast" / "weather.db"

    dev_missing = device_catalog.load_model_devices()
    assert dev_missing["status"] == "missing"
    assert dev_missing["model_name"] == "zhongshan"
    assert Path(str(dev_missing["db_path"])) == ws_sim / "zhongshan" / "sqldb" / "model" / "devices.db"

    # 验证在指定 workspace/scene 下放置 samp_define.db 可被自动识别
    samp_path = ws_sim / "zhongshan" / "sqldb" / "samp" / "samp_define.db"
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
    assert len(samp_res["points"]) == 1
    assert samp_res["points"][0]["samp_point_id"] == "SAMP_ZS_01"

    # 空白字符串参数应回退默认值
    cfg_blank = config.configure(workspace="   ", scene="")
    assert cfg_blank.workspace == Path(config.WORKSPACE)
    assert cfg_blank.scene == config.SCENE
    assert cfg_blank.overridden is False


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
def test_all_entrypoints_expose_workspace_and_scene_cli_options(script_rel: str) -> None:
    """所有入口脚本均必须声明 --workspace 与 --scene 命令行参数。"""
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
    assert "--workspace" in proc.stdout
    assert "--scene" in proc.stdout


def test_init_db_and_train_model_cli_use_specified_workspace_and_scene(tmp_path: Path) -> None:
    """验证 init_forecast_db.py 与 train_model.py 按 CLI 指定的 workspace/scene 独立建库与训练。"""
    ws = tmp_path / "custom_ws"
    scene = "custom_station"
    expected_dir = ws / scene / "sqldb" / "forecast"

    init_proc = subprocess.run(
        [
            sys.executable,
            str(ROOT / "scripts" / "init_forecast_db.py"),
            "--workspace",
            str(ws),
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


def test_serve_web_cli_respects_workspace_and_scene(tmp_path: Path) -> None:
    """验证 serve_web.py 通过 --workspace / --scene 启动后严格绑定对应目录并在 /api/health 返回。"""
    ws = tmp_path / "web_ws"
    scene = "web_scene"
    port = _pick_free_port()
    proc = subprocess.Popen(
        [
            sys.executable,
            "-u",
            str(ROOT / "scripts" / "serve_web.py"),
            "--workspace",
            str(ws),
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
        assert health["scene"] == scene
        expected_renew = ws / scene / "sqldb" / "forecast" / "renewgen.db"
        assert Path(health["path"]) == expected_renew
        assert expected_renew.is_file()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
