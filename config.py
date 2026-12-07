"""全平台统一格式运行配置模块（workspace + runtime + scene + host + port/ports）。

结构约定：
1. 【公共标准段】所有模块格式完全一致，统一管理 ``WORKSPACE``、``RUNTIME``、``SCENE``、``HOST``、
   ``PORT``（主服务默认端口）与 ``PORTS``（多服务端口映射表，如 ``web`` / ``mcp`` / ``portal`` / ``daemon``）、
   统一优先级解析、路径与端口合法性校验、运行时覆盖监听与 CLI 参数注册；
2. 【模块专有扩展段】仅在本模块底部扩展各自专有的路径派生与业务配置（各自内容各自处理）。

配置优先级（由高到低）：
1. 入口命令行显式传入（``--workspace`` / ``--runtime`` / ``--scene`` / ``--host`` / ``--port``）或显式调用 ``configure(...)``；
2. 环境变量（``{ENV_PREFIX}_WORKSPACE`` / ``{ENV_PREFIX}_RUNTIME`` / ``{ENV_PREFIX}_SCENE`` /
   ``{ENV_PREFIX}_HOST`` / ``{ENV_PREFIX}_<SERVICE>_PORT`` / ``{ENV_PREFIX}_PORT``）；
3. 本文件顶部 ``WORKSPACE`` / ``RUNTIME`` / ``SCENE`` / ``HOST`` / ``PORT`` / ``PORTS`` 默认配置值。

统一目录拼接规则：
    <WORKSPACE>[/<SCENE>][/<RUNTIME>]
    （``SCENE`` 或 ``RUNTIME`` 为空字符串 ``""`` 时自动跳过对应目录层级）
"""

from __future__ import annotations

import argparse
import os
import re
import threading
from dataclasses import dataclass
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Callable, Mapping

# ==================== 1. 公共基础配置（统一由上级公共 config.py 下发） ====================
MODULE_NAME: str = "forecast"
ENV_PREFIX: str = "FORECAST"

# 本模块仓库根目录（用于解析相对路径形式的 WORKSPACE）
PROJECT_ROOT: Path = Path(__file__).resolve().parent


def _load_platform_defaults(
    module_name: str,
    project_root: Path,
    fallback: Mapping[str, object],
) -> dict[str, object]:
    """优先从上级公共 config.py（如 D:\\codex\\config.py）加载公用字段，缺失时平滑回退。"""
    import importlib.util
    import sys

    shared_path = project_root.parent / "config.py"
    if shared_path.is_file():
        mod_key = "_codex_platform_config"
        shared_mod = sys.modules.get(mod_key)
        cached_file = getattr(shared_mod, "__file__", None) if shared_mod is not None else None
        if shared_mod is None or not cached_file or Path(cached_file).resolve() != shared_path.resolve():
            spec = importlib.util.spec_from_file_location(mod_key, shared_path)
            if spec is not None and spec.loader is not None:
                loaded = importlib.util.module_from_spec(spec)
                sys.modules[mod_key] = loaded
                spec.loader.exec_module(loaded)
                shared_mod = loaded
        getter = getattr(shared_mod, "get_module_config", None)
        if callable(getter):
            return dict(getter(module_name, project_root=project_root, fallback=fallback))
    return {
        "workspace": fallback["workspace"],
        "runtime": fallback["runtime"],
        "scene": fallback["scene"],
        "host": fallback["host"],
        "port": fallback["port"],
        "ports": dict(fallback["ports"]),  # type: ignore[arg-type]
    }


# 默认工作区 / 运行态 / 场景 / 监听地址 / 端口统一从公共 config.py 读取（独立部署无上级文件时使用兜底）
_PLATFORM_DEFAULTS = _load_platform_defaults(
    MODULE_NAME,
    PROJECT_ROOT,
    fallback={
        "workspace": "../workspace",
        "runtime": "realtime",
        "scene": "qinling",
        "host": "127.0.0.1",
        "port": 18765,
        "ports": {"web": 18765, "mcp": 18766},
    },
)
WORKSPACE: str = str(_PLATFORM_DEFAULTS["workspace"])
RUNTIME: str = str(_PLATFORM_DEFAULTS["runtime"])
SCENE: str = str(_PLATFORM_DEFAULTS["scene"])
HOST: str = str(_PLATFORM_DEFAULTS["host"])
PORT: int = int(_PLATFORM_DEFAULTS["port"])  # type: ignore[arg-type]
PORTS: dict[str, int] = {str(k): int(v) for k, v in dict(_PLATFORM_DEFAULTS["ports"]).items()}  # type: ignore[arg-type]


# ==================== 2. 公共标准配置核心（跨模块格式完全一致） ====================
def normalize_subpath(value: str | os.PathLike[str] | None, *, field_name: str = "subpath") -> str:
    """规范化并校验相对子路径（runtime / scene），禁止绝对路径与向上穿越（..）。"""
    if value is None:
        return ""
    raw = os.fspath(value).strip()
    if not raw or raw in (".", "./", ".\\"):
        return ""
    if PureWindowsPath(raw).is_absolute() or PurePosixPath(raw).is_absolute() or raw.startswith(("/", "\\")):
        raise ValueError(f"{field_name} 必须是相对子路径，不能使用绝对路径：{raw!r}")
    parts: list[str] = []
    for part in raw.replace("\\", "/").split("/"):
        if not part or part == ".":
            continue
        if part == "..":
            raise ValueError(f"{field_name} 不能包含向上穿越路径 '..'：{raw!r}")
        parts.append(part)
    return "/".join(parts)


def normalize_host(value: str | None, *, default: str = HOST) -> str:
    """规范化监听主机地址；未指定或为空白字符串时回退默认值。"""
    if value is None:
        return str(default).strip() or "127.0.0.1"
    text = str(value).strip()
    return text if text else (str(default).strip() or "127.0.0.1")


def normalize_port(value: int | str | None, *, default: int = PORT) -> int:
    """规范化并校验监听端口（必须在 1..65535 之间）。"""
    if value is None or (isinstance(value, str) and not value.strip()):
        port = int(default)
    elif isinstance(value, bool):
        raise ValueError(f"port 必须为 1..65535 的整数，不能为布尔值：{value!r}")
    else:
        try:
            port = int(str(value).strip())
        except (TypeError, ValueError) as exc:
            raise ValueError(f"port 必须为 1..65535 的整数：{value!r}") from exc
    if not (1 <= port <= 65535):
        raise ValueError(f"port 超出合法范围（1..65535）：{port}")
    return port


def _normalize_service_key(service: str) -> str:
    """规范化多服务端口表中的服务标识键名。"""
    key = str(service).strip().lower()
    if not key:
        raise ValueError("service 标识不能为空")
    return key


def _service_env_token(service: str) -> str:
    """将服务名转为环境变量片段（如 ``scdfe-d`` -> ``SCDFE_D``）。"""
    return re.sub(r"[^A-Za-z0-9]+", "_", _normalize_service_key(service)).strip("_").upper()


def _resolve_workspace_path(
    value: str | os.PathLike[str],
    *,
    base_dir: Path | None = None,
) -> Path:
    """将工作区路径规范化为绝对 Path（相对路径默认相对于 PROJECT_ROOT 解析）。"""
    path = Path(os.fspath(value)).expanduser()
    if not path.is_absolute():
        anchor = base_dir.resolve() if base_dir is not None else PROJECT_ROOT
        path = anchor / path
    return Path(os.path.abspath(path))


@dataclass(frozen=True)
class BaseRuntimeConfig:
    """全平台统一运行配置基类（workspace / runtime / scene / host / port + 多服务 ports）。"""

    workspace: Path
    runtime: str
    scene: str
    host: str
    port: int
    ports: tuple[tuple[str, int], ...] = ()
    overridden: bool = False
    path_overridden: bool = False

    @property
    def ports_dict(self) -> dict[str, int]:
        """以普通字典返回全部命名服务的端口映射。"""
        return dict(self.ports)

    def get_port(self, service: str | None = None) -> int:
        """按服务名获取端口；未指定服务名或服务未在 ports 中登记时回退主端口 ``self.port``。"""
        if service is None or not str(service).strip():
            return self.port
        key = _normalize_service_key(service)
        return self.ports_dict.get(key, self.port)

    @property
    def scene_root_dir(self) -> Path:
        """当前场景共享根目录（``<workspace>/<scene>``；``scene`` 为空时等于 ``workspace``）。"""
        target = Path(os.path.abspath(self.workspace / self.scene)) if self.scene else self.workspace
        try:
            target.relative_to(self.workspace)
        except ValueError as exc:
            raise ValueError(f"scene 路径不能超出 workspace 根目录：{self.scene!r}") from exc
        return target

    @property
    def runtime_dir(self) -> Path:
        """当前场景运行态目录（``<workspace>[/<scene>][/<runtime>]``）。"""
        base = self.scene_root_dir
        target = Path(os.path.abspath(base / self.runtime)) if self.runtime else base
        try:
            target.relative_to(self.workspace)
        except ValueError as exc:
            raise ValueError(f"runtime 路径不能超出 workspace 根目录：{self.runtime!r}") from exc
        return target

    @property
    def scene_dir(self) -> Path:
        """当前场景生效根目录（``<workspace>[/<scene>][/<runtime>]``，等同于 ``runtime_dir``）。"""
        return self.runtime_dir

    @property
    def sqldb_dir(self) -> Path:
        """当前场景 SQLite 数据库根目录（``<scene_dir>/sqldb``）。"""
        return self.scene_dir / "sqldb"

    def to_dict(self) -> dict[str, object]:
        """导出统一的公共配置摘要，便于日志与健康检查展示。"""
        return {
            "module": MODULE_NAME,
            "workspace": str(self.workspace),
            "runtime": self.runtime,
            "scene": self.scene,
            "host": self.host,
            "port": self.port,
            "ports": self.ports_dict,
            "scene_dir": str(self.scene_dir),
            "sqldb_dir": str(self.sqldb_dir),
        }


# ==================== 3. 模块专有配置与路径扩展区（各自内容各自处理） ====================
@dataclass(frozen=True)
class RuntimeConfig(BaseRuntimeConfig):
    """Forecast 模块运行配置：在公共基类上扩展预测三库、设备库与 SAMP 路径。"""

    @property
    def forecast_db_dir(self) -> Path:
        """预测三库所在目录（``<scene_dir>/sqldb/forecast``）。"""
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
        """外部只读设备模型库路径（``<scene_dir>/sqldb/model/devices.db``）。"""
        return self.sqldb_dir / "model" / "devices.db"

    @property
    def samp_define_candidates(self) -> tuple[Path, ...]:
        """SAMP 采样定义库候选路径（按场景运行态专用 -> 场景共享 -> 工作区共享顺序去重）。"""
        raw = (
            self.sqldb_dir / "samp" / "samp_define.db",
            self.scene_root_dir / "samp" / "samp_define.db",
            self.workspace / "samp" / "samp_define.db",
        )
        seen: set[Path] = set()
        ordered: list[Path] = []
        for item in raw:
            if item not in seen:
                seen.add(item)
                ordered.append(item)
        return tuple(ordered)

    def to_dict(self) -> dict[str, object]:
        """在公共摘要基础上追加预测模块专有路径。"""
        base = super().to_dict()
        base.update(
            {
                "forecast_db_dir": str(self.forecast_db_dir),
                "devices_db_path": str(self.devices_db_path),
            }
        )
        return base


# ==================== 4. 公共运行时管理与统一 CLI 参数接口 ====================
ConfigListener = Callable[[RuntimeConfig], None]

_CONFIG_LOCK = threading.RLock()
_LISTENERS: list[ConfigListener] = []


def _read_env(*names: str) -> str | None:
    """按顺序读取环境变量，未设置返回 None（允许显式设置为空字符串以清空 runtime/scene）。"""
    for name in names:
        if name in os.environ:
            return os.environ[name]
    return None


def _default_ports_map() -> dict[str, int]:
    """构建默认多服务端口字典（若 PORTS 为空则以 default -> PORT 兜底）。"""
    merged: dict[str, int] = {}
    for key, val in PORTS.items():
        merged[_normalize_service_key(key)] = normalize_port(val, default=PORT)
    if not merged:
        merged["default"] = normalize_port(PORT, default=PORT)
    return merged


def resolve_config(
    workspace: str | os.PathLike[str] | None = None,
    runtime: str | os.PathLike[str] | None = None,
    scene: str | os.PathLike[str] | None = None,
    host: str | None = None,
    port: int | str | None = None,
    *,
    service: str | None = None,
    ports: Mapping[str, int | str] | None = None,
    use_env: bool = True,
    base_dir: Path | None = None,
) -> RuntimeConfig:
    """无副作用地解析生效配置：显式参数 > 环境变量 > 本模块默认常量。

    - ``workspace`` / ``host`` / ``port`` 为 ``None`` 或空白字符串时回退环境变量或默认值；
    - ``runtime`` / ``scene`` 为 ``None`` 时回退环境变量或默认值；显式传入空字符串 ``""`` 表示主动跳过该层目录；
    - 多服务场景下，传入 ``service="mcp"`` 时 ``port`` 优先绑定并覆盖 ``ports["mcp"]``，同时支持
      ``{ENV_PREFIX}_<SERVICE>_PORT`` 独立环境变量与 ``ports={...}`` 批量端口覆盖。
    """
    prefix = ENV_PREFIX.strip().upper()
    ws_override = workspace is not None and bool(os.fspath(workspace).strip())
    rt_override = runtime is not None
    sc_override = scene is not None
    host_override = host is not None and bool(str(host).strip())
    port_override = port is not None and (not isinstance(port, str) or bool(port.strip()))
    ports_override = bool(ports)

    if ws_override:
        ws_raw: str | os.PathLike[str] = workspace  # type: ignore[assignment]
    else:
        env_ws = _read_env(f"{prefix}_WORKSPACE", f"{prefix}_WORKSPACE_ROOT") if (use_env and prefix) else None
        ws_raw = env_ws.strip() if (env_ws is not None and env_ws.strip()) else WORKSPACE

    if rt_override:
        rt_raw = runtime
    else:
        env_rt = _read_env(f"{prefix}_RUNTIME", f"{prefix}_RUNTIME_NAME") if (use_env and prefix) else None
        rt_raw = env_rt if env_rt is not None else RUNTIME

    if sc_override:
        sc_raw = scene
    else:
        env_sc = _read_env(f"{prefix}_SCENE", f"{prefix}_SCENE_NAME") if (use_env and prefix) else None
        sc_raw = env_sc if env_sc is not None else SCENE

    if host_override:
        host_raw: str | None = host
    else:
        env_host = _read_env(f"{prefix}_HOST") if (use_env and prefix) else None
        host_raw = env_host if (env_host is not None and env_host.strip()) else HOST

    # 多服务端口合并：默认 PORTS -> 环境变量 {PREFIX}_<SERVICE>_PORT -> 显式 ports 映射
    resolved_ports = _default_ports_map()
    if use_env and prefix:
        for svc_key, default_p in list(resolved_ports.items()):
            env_svc_port = _read_env(f"{prefix}_{_service_env_token(svc_key)}_PORT")
            if env_svc_port is not None and env_svc_port.strip():
                resolved_ports[svc_key] = normalize_port(env_svc_port, default=default_p)
    if ports:
        for svc_key, val in ports.items():
            norm_key = _normalize_service_key(svc_key)
            resolved_ports[norm_key] = normalize_port(val, default=resolved_ports.get(norm_key, PORT))

    # 解析当前入口生效主端口（若指定 service，则优先联动该服务端口）
    svc_key = _normalize_service_key(service) if (service is not None and str(service).strip()) else None
    if svc_key is not None:
        default_svc_port = resolved_ports.get(svc_key, normalize_port(PORT, default=PORT))
        if port_override:
            active_port = normalize_port(port, default=default_svc_port)
        elif use_env and prefix:
            env_specific = _read_env(f"{prefix}_{_service_env_token(svc_key)}_PORT")
            if env_specific is not None and env_specific.strip():
                active_port = normalize_port(env_specific, default=default_svc_port)
            else:
                active_port = default_svc_port
        else:
            active_port = default_svc_port
        resolved_ports[svc_key] = active_port
    else:
        if port_override:
            active_port = normalize_port(port, default=PORT)
        else:
            env_port = _read_env(f"{prefix}_PORT") if (use_env and prefix) else None
            active_port = normalize_port(env_port, default=PORT) if (env_port is not None and env_port.strip()) else normalize_port(PORT, default=PORT)
        if port_override and not ports_override:
            for k, v in PORTS.items():
                if v == PORT:
                    resolved_ports[_normalize_service_key(k)] = active_port
                    break

    path_overridden = ws_override or rt_override or sc_override
    return RuntimeConfig(
        workspace=_resolve_workspace_path(ws_raw, base_dir=base_dir),
        runtime=normalize_subpath(rt_raw, field_name="runtime"),
        scene=normalize_subpath(sc_raw, field_name="scene"),
        host=normalize_host(host_raw, default=HOST),
        port=active_port,
        ports=tuple(resolved_ports.items()),
        overridden=path_overridden or host_override or port_override or ports_override,
        path_overridden=path_overridden,
    )


_ACTIVE_CONFIG: RuntimeConfig = resolve_config()


def get_config() -> RuntimeConfig:
    """获取当前进程生效的运行配置对象。"""
    with _CONFIG_LOCK:
        return _ACTIVE_CONFIG


def get_workspace(override: str | os.PathLike[str] | None = None) -> Path:
    """获取当前生效的 workspace 绝对路径（未锁定时动态读取最新常量与环境变量）。"""
    if override is not None and os.fspath(override).strip():
        return _resolve_workspace_path(override)
    return resolve_config().workspace if not get_config().path_overridden else get_config().workspace


def get_runtime(override: str | os.PathLike[str] | None = None) -> str:
    """获取当前生效的 runtime 名称（空字符串表示跳过运行态目录层；未锁定时动态读取）。"""
    if override is not None:
        return normalize_subpath(override, field_name="runtime")
    return resolve_config().runtime if not get_config().path_overridden else get_config().runtime


def get_scene(override: str | os.PathLike[str] | None = None) -> str:
    """获取当前生效的 scene 名称（空字符串表示跳过场景目录层；未锁定时动态读取）。"""
    if override is not None:
        return normalize_subpath(override, field_name="scene")
    return resolve_config().scene if not get_config().path_overridden else get_config().scene


def get_host(override: str | None = None) -> str:
    """获取当前生效的监听主机地址（未锁定时动态读取最新常量与环境变量）。"""
    if override is not None and str(override).strip():
        return normalize_host(override, default=HOST)
    return resolve_config().host if not get_config().overridden else get_config().host


def get_port(
    service: str | None = None,
    *,
    override: int | str | None = None,
) -> int:
    """获取当前生效的监听端口；多服务模块可按 ``service`` 名称读取对应端口（未锁定时动态读取）。"""
    base_cfg = resolve_config(service=service) if not get_config().overridden else get_config()
    base_port = base_cfg.get_port(service)
    if override is not None and (not isinstance(override, str) or override.strip()):
        return normalize_port(override, default=base_port)
    return base_port


def get_ports() -> dict[str, int]:
    """获取当前生效的全部命名服务端口映射表（未锁定时动态读取最新常量与环境变量）。"""
    return resolve_config().ports_dict if not get_config().overridden else get_config().ports_dict


def get_scene_dir(
    workspace: str | os.PathLike[str] | None = None,
    runtime: str | os.PathLike[str] | None = None,
    scene: str | os.PathLike[str] | None = None,
) -> Path:
    """获取当前或指定参数对应的场景生效根目录（``<workspace>[/<scene>][/<runtime>]``）。"""
    current = get_config() if get_config().path_overridden else resolve_config()
    if workspace is None and runtime is None and scene is None:
        return current.scene_dir
    cfg = RuntimeConfig(
        workspace=get_workspace(workspace) if workspace is not None else current.workspace,
        runtime=get_runtime(runtime) if runtime is not None else current.runtime,
        scene=get_scene(scene) if scene is not None else current.scene,
        host=current.host,
        port=current.port,
        ports=current.ports,
        overridden=True,
        path_overridden=True,
    )
    return cfg.scene_dir


def get_sqldb_dir(
    workspace: str | os.PathLike[str] | None = None,
    runtime: str | os.PathLike[str] | None = None,
    scene: str | os.PathLike[str] | None = None,
) -> Path:
    """获取当前或指定参数对应的 SQLite 数据仓根目录（``<scene_dir>/sqldb``）。"""
    return get_scene_dir(workspace=workspace, runtime=runtime, scene=scene) / "sqldb"


def register_config_listener(listener: ConfigListener) -> None:
    """注册配置变更监听回调，用于在命令行覆盖配置后自动刷新依赖模块默认路径。"""
    with _CONFIG_LOCK:
        if listener not in _LISTENERS:
            _LISTENERS.append(listener)


def _notify_listeners(cfg: RuntimeConfig) -> None:
    with _CONFIG_LOCK:
        listeners = tuple(_LISTENERS)
    for listener in listeners:
        listener(cfg)


def configure(
    workspace: str | os.PathLike[str] | None = None,
    runtime: str | os.PathLike[str] | None = None,
    scene: str | os.PathLike[str] | None = None,
    host: str | None = None,
    port: int | str | None = None,
    *,
    service: str | None = None,
    ports: Mapping[str, int | str] | None = None,
    use_env: bool = True,
) -> RuntimeConfig:
    """更新当前进程生效的配置（含多服务端口）并通知所有依赖模块。"""
    global _ACTIVE_CONFIG
    cfg = resolve_config(
        workspace=workspace,
        runtime=runtime,
        scene=scene,
        host=host,
        port=port,
        service=service,
        ports=ports,
        use_env=use_env,
    )
    with _CONFIG_LOCK:
        _ACTIVE_CONFIG = cfg
    _notify_listeners(cfg)
    return cfg


def reset_config(*, use_env: bool = True) -> RuntimeConfig:
    """重置运行配置为默认解析结果（主要用于测试隔离）。"""
    return configure(workspace=None, runtime=None, scene=None, host=None, port=None, use_env=use_env)


def add_config_arguments(
    parser: argparse.ArgumentParser,
    *,
    service: str | None = None,
    include_server: bool = True,
) -> argparse.ArgumentParser:
    """为所有入口程序统一注册 ``--workspace``、``--runtime``、``--scene`` 及 ``--host`` / ``--port`` 参数。

    多服务模块的子服务入口传入 ``service="<name>"`` 即可自动以 ``PORTS[service]`` 作为默认端口说明。
    """
    parser.add_argument(
        "--workspace",
        "--workspace-root",
        "--workspace-dir",
        dest="workspace",
        default=None,
        help=f"工作区根目录路径（未指定时默认使用 config.WORKSPACE: {WORKSPACE}）",
    )
    parser.add_argument(
        "--runtime",
        "--runtime-name",
        dest="runtime",
        default=None,
        help=f"运行态目录名称，如 realtime / simulation，空串表示跳过（默认 config.RUNTIME: {RUNTIME!r}）",
    )
    parser.add_argument(
        "--scene",
        "--scene-name",
        "--scenario",
        dest="scene",
        default=None,
        help=f"场景名称或子路径，空串表示跳过（默认 config.SCENE: {SCENE!r}）",
    )
    if include_server:
        default_port = _default_ports_map().get(_normalize_service_key(service), PORT) if service else PORT
        port_label = f"config.PORTS[{service!r}]: {default_port}" if service else f"config.PORT: {default_port}"
        parser.add_argument(
            "--host",
            dest="host",
            default=None,
            help=f"服务监听主机地址（未指定时默认使用 config.HOST: {HOST}）",
        )
        parser.add_argument(
            "--port",
            dest="port",
            type=int,
            default=None,
            help=f"服务监听端口（未指定时默认使用 {port_label}）",
        )
    return parser


def apply_cli_config(
    args: argparse.Namespace,
    *,
    service: str | None = None,
) -> RuntimeConfig:
    """将 argparse 解析结果中的 ``workspace`` / ``runtime`` / ``scene`` / ``host`` / ``port`` 应用到全局配置。"""
    return configure(
        workspace=getattr(args, "workspace", None),
        runtime=getattr(args, "runtime", None),
        scene=getattr(args, "scene", None),
        host=getattr(args, "host", None),
        port=getattr(args, "port", None),
        service=service,
    )


__all__ = [
    "MODULE_NAME",
    "ENV_PREFIX",
    "PROJECT_ROOT",
    "WORKSPACE",
    "RUNTIME",
    "SCENE",
    "HOST",
    "PORT",
    "PORTS",
    "BaseRuntimeConfig",
    "RuntimeConfig",
    "normalize_subpath",
    "normalize_host",
    "normalize_port",
    "resolve_config",
    "get_config",
    "get_workspace",
    "get_runtime",
    "get_scene",
    "get_host",
    "get_port",
    "get_ports",
    "get_scene_dir",
    "get_sqldb_dir",
    "configure",
    "reset_config",
    "register_config_listener",
    "add_config_arguments",
    "apply_cli_config",
]
