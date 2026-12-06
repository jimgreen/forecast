"""南极考察站新能源预测平台 · 运行工作区（workspace）与场景（scene）统一配置模块。

默认配置集中定义在本文件的 ``WORKSPACE`` 与 ``SCENE`` 常量中：
- 运行数据目录：``<workspace>/<scene>/sqldb/forecast/``（``renewgen.db`` / ``load.db`` / ``weather.db``）
- 设备模型库：``<workspace>/<scene>/sqldb/model/devices.db``
- 采样定义库：优先 ``<workspace>/<scene>/sqldb/samp/samp_define.db``，其次回退工作区共享 ``samp/samp_define.db``

各入口程序均应通过 ``add_config_arguments()`` 与 ``apply_cli_config()`` 支持 ``--workspace`` 与 ``--scene``
命令行参数：有指定值时使用命令行指定值，未指定时自动回退到本模块的 ``WORKSPACE`` 与 ``SCENE``。
"""

from __future__ import annotations

import argparse
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

# 默认工作区根目录与场景名（全项目唯一配置源，避免在业务模块中硬编码）
WORKSPACE: str = r"D:\codex\workspace\realtime"
SCENE: str = "qinling"


@dataclass(frozen=True)
class RuntimeConfig:
    """不可变的运行时工作区与场景配置，统一派生全部数据仓路径。"""

    workspace: Path
    scene: str
    overridden: bool = False

    @property
    def scene_dir(self) -> Path:
        """当前场景根目录（``<workspace>/<scene>``）。"""
        return self.workspace / self.scene

    @property
    def sqldb_dir(self) -> Path:
        """当前场景 SQLite 数据库根目录（``<workspace>/<scene>/sqldb``）。"""
        return self.scene_dir / "sqldb"

    @property
    def forecast_db_dir(self) -> Path:
        """预测三库所在目录（``<workspace>/<scene>/sqldb/forecast``）。"""
        return self.sqldb_dir / "forecast"

    @property
    def renewgen_db_path(self) -> Path:
        """新能源预测数据库路径（``renewgen.db``）。"""
        return self.forecast_db_dir / "renewgen.db"

    @property
    def load_db_path(self) -> Path:
        """负荷预测数据库路径（``load.db``）。"""
        return self.forecast_db_dir / "load.db"

    @property
    def weather_db_path(self) -> Path:
        """气象预测数据库路径（``weather.db``）。"""
        return self.forecast_db_dir / "weather.db"

    @property
    def devices_db_path(self) -> Path:
        """外部只读设备模型库路径（``devices.db``）。"""
        return self.sqldb_dir / "model" / "devices.db"

    @property
    def samp_define_candidates(self) -> tuple[Path, ...]:
        """SAMP 采样定义库候选路径（按场景专用 -> 当前工作区共享 -> 上级工作区共享顺序去重）。"""
        raw = (
            self.sqldb_dir / "samp" / "samp_define.db",
            self.workspace / "samp" / "samp_define.db",
            self.workspace.parent / "samp" / "samp_define.db",
        )
        seen: set[Path] = set()
        ordered: list[Path] = []
        for item in raw:
            if item not in seen:
                seen.add(item)
                ordered.append(item)
        return tuple(ordered)

    def to_dict(self) -> dict[str, str]:
        """导出便于日志与健康检查展示的配置摘要字典。"""
        return {
            "workspace": str(self.workspace),
            "scene": self.scene,
            "scene_dir": str(self.scene_dir),
            "forecast_db_dir": str(self.forecast_db_dir),
            "devices_db_path": str(self.devices_db_path),
        }


ConfigListener = Callable[[RuntimeConfig], None]

_CONFIG_LOCK = threading.RLock()
_LISTENERS: list[ConfigListener] = []


def _normalize_workspace(value: str | Path | None) -> tuple[Path, bool]:
    """规整工作区路径；未指定或为空字符串时回退到 ``WORKSPACE``。"""
    if value is None:
        return Path(WORKSPACE), False
    text = str(value).strip()
    if not text:
        return Path(WORKSPACE), False
    return Path(text), True


def _normalize_scene(value: str | None) -> tuple[str, bool]:
    """规整场景名称；未指定或为空字符串时回退到 ``SCENE``。"""
    if value is None:
        return SCENE, False
    text = str(value).strip()
    if not text:
        return SCENE, False
    return text, True


def resolve_config(
    workspace: str | Path | None = None,
    scene: str | None = None,
) -> RuntimeConfig:
    """无副作用地解析指定工作区与场景对应的配置对象，未指定项回退默认值。"""
    ws_path, ws_custom = _normalize_workspace(workspace)
    scene_name, scene_custom = _normalize_scene(scene)
    return RuntimeConfig(
        workspace=ws_path,
        scene=scene_name,
        overridden=ws_custom or scene_custom,
    )


_ACTIVE_CONFIG: RuntimeConfig = resolve_config()


def get_config() -> RuntimeConfig:
    """获取当前生效的运行配置。"""
    with _CONFIG_LOCK:
        return _ACTIVE_CONFIG


def register_config_listener(listener: ConfigListener) -> None:
    """注册配置变更回调，用于在命令行覆盖配置后自动刷新依赖模块的默认路径。"""
    with _CONFIG_LOCK:
        if listener not in _LISTENERS:
            _LISTENERS.append(listener)


def _notify_listeners(cfg: RuntimeConfig) -> None:
    with _CONFIG_LOCK:
        listeners = tuple(_LISTENERS)
    for listener in listeners:
        listener(cfg)


def configure(
    workspace: str | Path | None = None,
    scene: str | None = None,
) -> RuntimeConfig:
    """更新当前进程生效的 ``workspace`` 与 ``scene`` 配置并通知所有依赖模块。

    参数为 ``None`` 或空白字符串时，自动回退使用本模块 ``WORKSPACE`` / ``SCENE`` 默认值。
    """
    global _ACTIVE_CONFIG
    cfg = resolve_config(workspace=workspace, scene=scene)
    with _CONFIG_LOCK:
        _ACTIVE_CONFIG = cfg
    _notify_listeners(cfg)
    return cfg


def reset_config() -> RuntimeConfig:
    """重置运行配置为 ``config.py`` 默认值（主要用于测试隔离）。"""
    return configure(workspace=None, scene=None)


def add_config_arguments(parser: argparse.ArgumentParser) -> argparse.ArgumentParser:
    """为入口程序统一注册 ``--workspace`` 与 ``--scene`` 命令行参数。"""
    parser.add_argument(
        "--workspace",
        default=None,
        help=f"工作区目录路径（未指定时默认使用 config.WORKSPACE: {WORKSPACE}）",
    )
    parser.add_argument(
        "--scene",
        default=None,
        help=f"场景名称（未指定时默认使用 config.SCENE: {SCENE}）",
    )
    return parser


def apply_cli_config(args: argparse.Namespace) -> RuntimeConfig:
    """根据已解析的命令行参数应用工作区与场景配置并返回生效结果。"""
    return configure(
        workspace=getattr(args, "workspace", None),
        scene=getattr(args, "scene", None),
    )


__all__ = [
    "WORKSPACE",
    "SCENE",
    "RuntimeConfig",
    "resolve_config",
    "get_config",
    "configure",
    "reset_config",
    "register_config_listener",
    "add_config_arguments",
    "apply_cli_config",
]
