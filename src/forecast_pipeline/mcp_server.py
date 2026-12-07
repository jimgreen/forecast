"""南极考察站高比例新能源预测平台 · 官方 MCP Python SDK 服务端。

基于官方 `mcp.server.fastmcp.FastMCP` 构建，直接复用平台三库 SQLite/RTDB 分仓、
5 套预测算法（含 GBDT 梯度提升树）、共形分位区间（P10/P50/P90 与储能建议备用裕度）、
多源 NWP 赛马及防退化自动滚动更新等全部真实后端能力。

传输协议：
- **推荐默认**：`streamable-http`，同时开放 `POST/GET/DELETE /mcp` 与 `/api/mcp`；
- **同端口集成**：提供 `StreamableHTTPBridge`，可直接挂入 `scripts/serve_web.py`（18765 端口），零额外进程；
- **可选兼容**：支持 `stdio` 与 `sse`。

命名与安全规范：
- 全部工具统一带模块前缀 `forecast_`；
- 严格区分只读查询与写库/模型变更工具，并在 `description`、`ToolAnnotations` 与 `meta` 中清晰标注风险等级。
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import functools
import importlib.util
import json
import logging
import math
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal, TypeVar

import pandas as pd
import uvicorn
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from starlette.applications import Starlette
from starlette.routing import Route

from . import config as app_config
from .runtime_log import (
    DailyRuntimeLogger,
    _parse_retention_days,
    configure_runtime_logger,
    get_runtime_logger,
)

ROOT = Path(__file__).resolve().parents[2]
SERVE_WEB_PATH = ROOT / "scripts" / "serve_web.py"

TOOL_MODULE_PREFIX = "forecast_"
_ALLOWED_LOG_LEVELS = {"DEBUG", "INFO", "WARNING", "ERROR"}


def _normalize_query_level(level: str | None) -> str:
    """校验并规整运行日志级别过滤参数（支持 INFO / WARNING / ERROR 或留空）。"""
    raw = str(level or "").strip().upper()
    if raw in {"", "ALL"}:
        return ""
    if raw == "WARN":
        return "WARNING"
    if raw in {"CRITICAL", "FATAL"}:
        return "ERROR"
    if raw in _ALLOWED_LOG_LEVELS:
        return raw
    raise ValueError("level 仅支持 INFO / WARNING / ERROR（或留空表示全部）")


def _split_filename_filter(filename: str | None) -> tuple[str, str]:
    """区分精确 .log 文件名与模糊名称子串，并拦截路径穿越字符。"""
    clean = str(filename or "").strip()
    if not clean:
        return "", ""
    if "/" in clean or "\\" in clean or ".." in clean:
        raise ValueError("无效的日志文件名")
    if clean.lower().endswith(".log"):
        return clean, ""
    return "", clean


def _resolve_runtime_logger(service_obj: Any | None = None) -> DailyRuntimeLogger:
    """获取当前 Forecast 按天运行日志器；未初始化时优先复用业务引擎或按默认目录懒初始化。"""
    cur = get_runtime_logger()
    if cur is not None:
        return cur
    if service_obj is not None:
        ensure_fn = getattr(service_obj, "_ensure_runtime_logger", None)
        if callable(ensure_fn):
            return ensure_fn()
    try:
        from . import storage as _storage

        db_path = getattr(_storage, "DEFAULT_RENEWGEN_DB_PATH", None) or getattr(_storage, "DEFAULT_DB_PATH", None)
        log_dir = (Path(str(db_path)).resolve().parent / "logs") if db_path else (ROOT / "logs")
    except Exception:
        log_dir = ROOT / "logs"
    return configure_runtime_logger(log_dir, module="forecast", env_prefix="FORECAST")

DomainLiteral = Literal["weather", "renewable", "load", "all"]
RunDomainLiteral = Literal["weather", "renewable", "load"]
HorizonLiteral = Literal["week_ahead", "day_ahead", "ultrashort"]
StrategyLiteral = Literal[
    "hybrid_ridge",
    "ridge_baseline",
    "seasonal_persistence",
    "nonlinear_boost",
    "gbdt_tree",
]
GranularityLiteral = Literal["day", "month", "year"]
GuardModeLiteral = Literal["anti_degrade", "always_activate"]

_DEFAULT_SERVICE: Any = None

SERVER_INSTRUCTIONS = (
    "你是南极秦岭站高比例新能源微电网预测平台（15 分钟分辨率，96 点/天）的官方 MCP 服务。"
    "全部工具均带有 `forecast_` 模块前缀，按风险等级分为三类：\n"
    "1. `[只读]`（readOnlyHint=true）：健康检查、点位查询、全景总览、调度曲线、四线监视、周期统计、模型台账、NWP 赛马与 5 模型比武，可放心调用；\n"
    "2. `[写库]`（risk_level=write）：`forecast_run_prediction` 会执行真实预测并写入对应分库；\n"
    "3. `[高危写库]`（destructiveHint=true, requires_confirmation=true）：`forecast_optimize_nwp_weights`、"
    "`forecast_publish_ensemble`、`forecast_train_model`、`forecast_run_rolling_update` 会修改线上融合权重、"
    "发布正式集成曲线或切换线上生效模型，调用前请确认操作对象与业务域。"
)


def _tool_meta(risk_level: Literal["read", "write", "high_risk_write"], category: str) -> dict[str, Any]:
    """生成统一的工具模块归属与安全分级元数据。"""
    return {
        "module": "forecast",
        "prefix": TOOL_MODULE_PREFIX,
        "category": category,
        "risk_level": risk_level,
        "requires_confirmation": risk_level == "high_risk_write",
    }


def _to_json_safe(obj: Any) -> Any:
    """递归将 NumPy/Pandas/Path/NaN 等对象规整为严格 JSON 兼容结构。"""
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        return None if (math.isnan(obj) or math.isinf(obj)) else obj
    if isinstance(obj, Path):
        return str(obj)
    if isinstance(obj, dict):
        return {str(k): _to_json_safe(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple, set)):
        return [_to_json_safe(v) for v in obj]
    item_fn = getattr(obj, "item", None)
    if callable(item_fn):
        try:
            return _to_json_safe(item_fn())
        except Exception:
            pass
    tolist_fn = getattr(obj, "tolist", None)
    if callable(tolist_fn):
        try:
            return _to_json_safe(tolist_fn())
        except Exception:
            pass
    iso_fn = getattr(obj, "isoformat", None)
    if callable(iso_fn):
        try:
            return str(iso_fn())
        except Exception:
            pass
    return str(obj)


def _load_default_service() -> Any:
    """懒加载 scripts/serve_web.py 业务引擎，并屏蔽导入期间对 stdout 的输出以保护 stdio 通道。"""
    global _DEFAULT_SERVICE
    if _DEFAULT_SERVICE is not None:
        return _DEFAULT_SERVICE
    if not SERVE_WEB_PATH.is_file():
        raise FileNotFoundError(f"未找到后端服务模块: {SERVE_WEB_PATH}")
    spec = importlib.util.spec_from_file_location("forecast_mcp_backend_service", SERVE_WEB_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载后端服务模块: {SERVE_WEB_PATH}")
    mod = importlib.util.module_from_spec(spec)
    with contextlib.redirect_stdout(sys.stderr):
        spec.loader.exec_module(mod)
    _DEFAULT_SERVICE = mod
    return mod


def _domain_to_kind(domain: str) -> str:
    """将三域名称映射为后端 KINDS 枚举（weather / energy / combined）。"""
    d = str(domain or "renewable").strip().lower()
    if d == "weather":
        return "weather"
    if d in {"renewable", "load", "energy"}:
        return "energy"
    return "combined"


def _json_dumps(data: Any) -> str:
    return json.dumps(_to_json_safe(data), ensure_ascii=False, separators=(",", ":"))


_T = TypeVar("_T")


def _strip_heavy_keys(obj: dict[str, Any], heavy_keys: tuple[str, ...]) -> dict[str, Any]:
    """裁剪大数组明细字段并保留条数计数，显著降低 MCP 响应体积与大模型解析耗时。"""
    out: dict[str, Any] = {}
    for k, v in obj.items():
        if k in heavy_keys:
            if isinstance(v, list):
                out[f"{k}_count"] = len(v)
            continue
        out[k] = v
    return out


def create_mcp_server(
    service: Any | None = None,
    *,
    host: str | None = None,
    port: int | None = None,
    stateless_http: bool = True,
    json_response: bool = True,
    log_level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] = "WARNING",
) -> FastMCP:
    """创建并返回配置完备的官方 FastMCP 服务端实例。

    Args:
        service: 可选后端服务模块（测试或嵌入 serve_web 时可直接注入已有模块，默认懒加载）。
        host: Streamable HTTP / SSE 监听主机，未指定时从 config.get_host() 动态读取。
        port: Streamable HTTP / SSE 监听端口，未指定时从 config.get_port("mcp") 动态读取；显式传入 0 原样保留以支持随机空闲端口。
        stateless_http: Streamable HTTP 是否启用无状态模式（默认 True，兼顾官方客户端与网关直连 POST /mcp）。
        json_response: Streamable HTTP 是否优先返回标准 JSON 响应（默认 True，官方 SDK 客户端与 curl 均原生支持）。
        log_level: 日志级别，默认 WARNING。
    """
    resolved_host = app_config.get_host(host)
    if port is None:
        resolved_port = app_config.get_port("mcp")
    elif isinstance(port, int) and not isinstance(port, bool) and port == 0:
        resolved_port = 0
    else:
        resolved_port = app_config.get_port("mcp", override=port)

    def svc() -> Any:
        return service if service is not None else _load_default_service()

    # 独立高并发线程池：将所有阻塞型数据库查询/模型计算从 asyncio 事件循环卸载，
    # 彻底消除慢工具堵死 initialize / tools/list / 其他并发 MCP 请求的问题。
    tool_executor = ThreadPoolExecutor(max_workers=64, thread_name_prefix="forecast-mcp-worker")

    def _cached_read(cache_key: str, loader: Callable[[], _T]) -> _T:
        """复用 serve_web 的强一致三库文件签名热缓存（写库或外部 RTDB 变更自动失效）。"""
        s = svc()
        hot = getattr(s, "_HOT_CACHE", None)
        if hot is not None:
            hit = hot.get(cache_key)
            if hit is not None:
                return hit
        val = loader()
        if hot is not None:
            hot.set(cache_key, val)
        return val

    def _offload(fn: Callable[..., _T]) -> Callable[..., Any]:
        """将同步工具/资源函数包装为非阻塞协程（保留原始签名供 FastMCP 生成 Schema，并暴露 _sync_fn 供内部直调）。"""

        @functools.wraps(fn)
        async def _async_wrapper(*args: Any, **kwargs: Any) -> _T:
            loop = asyncio.get_running_loop()
            return await loop.run_in_executor(tool_executor, functools.partial(fn, *args, **kwargs))

        setattr(_async_wrapper, "_sync_fn", fn)
        return _async_wrapper

    mcp = FastMCP(
        name="antarctic-forecast-platform",
        instructions=SERVER_INSTRUCTIONS,
        host=resolved_host,
        port=resolved_port,
        log_level=log_level,
        streamable_http_path="/mcp",
        stateless_http=stateless_http,
        json_response=json_response,
    )
    setattr(mcp, "_forecast_executor", tool_executor)

    # =========================================================================
    # 一、只读查询类 MCP Tools（9 个，统一前缀 forecast_，readOnlyHint=True）
    # =========================================================================

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_system_health",
        title="[只读] 查询平台健康与三库状态",
        annotations=ToolAnnotations(
            title="[只读] 查询平台健康与三库状态",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "system"),
    )
    @_offload
    def forecast_get_system_health() -> dict[str, Any]:
        """[只读] 获取三库（renewgen/load/weather）健康状态、Schema 版本、各表行数、当前南极季相与自动滚动配置。"""

        def _load() -> dict[str, Any]:
            s = svc()
            health = s.DB.health()
            rolling_cfg = s.get_auto_rolling_config()
            now_utc = datetime.now(timezone.utc)
            season_phase = s.polar_season_phase(pd.DatetimeIndex([now_utc]))
            active_models = [m for m in s.DB.list_models(limit=200) if m.get("status") == "active"]
            schedules = [sc for sc in s.DB.list_schedules() if sc.get("enabled")]
            return _to_json_safe(
                {
                    "status": "ok",
                    "utc_now": now_utc.isoformat(),
                    "polar_season_phase": season_phase,
                    "active_model_count": len(active_models),
                    "enabled_schedule_count": len(schedules),
                    "rolling_update_config": rolling_cfg,
                    "database": health,
                }
            )

        return _cached_read("mcp:health", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}list_points",
        title="[只读] 查询预测点位台账",
        annotations=ToolAnnotations(
            title="[只读] 查询预测点位台账",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "points"),
    )
    @_offload
    def forecast_list_points(
        domain: DomainLiteral = "all",
        enabled_only: bool = False,
    ) -> dict[str, Any]:
        """[只读] 列出南极站预测点位定义（装机容量、额定负荷、关联气象站、经纬度、启用状态与默认模型）。

        Args:
            domain: 业务域过滤：weather（气象）、renewable（新能源）、load（负荷）或 all（全部）。
            enabled_only: 是否仅返回启用状态的点位。
        """
        d = str(domain).strip().lower()

        def _load() -> dict[str, Any]:
            s = svc()
            points = s.DB.list_points()
            filtered: list[dict[str, Any]] = []
            for p in points:
                if enabled_only and not p.get("enabled"):
                    continue
                p_dom = str(p.get("domain") or "mixed").lower()
                if d == "weather" and p_dom != "weather":
                    continue
                if d == "renewable" and p_dom not in {"renewable", "mixed"}:
                    continue
                if d == "load" and p_dom not in {"load", "mixed"}:
                    continue
                filtered.append(p)
            return _to_json_safe({"domain": d, "count": len(filtered), "points": filtered})

        return _cached_read(f"mcp:points:{d}:{int(bool(enabled_only))}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_overview",
        title="[只读] 获取全站全景总览",
        annotations=ToolAnnotations(
            title="[只读] 获取全站全景总览",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "dashboard"),
    )
    @_offload
    def forecast_get_overview(
        domain: DomainLiteral = "all",
        point_id: str | None = None,
        include_series: bool = False,
    ) -> dict[str, Any]:
        """[只读] 获取全景大屏核心摘要，含装机容量、风光/负荷峰值、建议储能旋转备用峰值、三尺度合格率及近期流水。

        Args:
            domain: 视角域（all / weather / renewable / load）。
            point_id: 可选指定点位编号（如 P001）。
            include_series: 是否返回完整逐点曲线数组（默认 False，保持高响应速度与紧凑包体）。
        """

        def _load() -> dict[str, Any]:
            s = svc()
            payload = s.build_overview_payload(scope="system", domain=domain, point_id=point_id)
            compact = dict(payload)
            if not include_series:
                if isinstance(compact.get("series"), list):
                    compact["series_count"] = len(compact["series"])
                    compact.pop("series", None)
                if isinstance(compact.get("recent_runs"), list):
                    compact["recent_runs"] = compact["recent_runs"][:8]
                if isinstance(compact.get("recent_evaluations"), list):
                    slim_evals = []
                    for ev in compact["recent_evaluations"][:6]:
                        if isinstance(ev, dict):
                            slim_evals.append(
                                {
                                    k: ev.get(k)
                                    for k in ("evaluation_id", "run_id", "point_id", "horizon", "status", "mae", "rmse", "bias", "nmae", "coverage", "evaluated_at")
                                    if k in ev
                                }
                            )
                    compact["recent_evaluations"] = slim_evals
            elif isinstance(compact.get("recent_runs"), list) and len(compact["recent_runs"]) > 12:
                compact["recent_runs"] = compact["recent_runs"][:12]
            return _to_json_safe(compact)

        return _cached_read(f"mcp:overview:{domain}:{point_id or ''}:{int(bool(include_series))}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_dispatch",
        title="[只读] 拉取调度预测与储能备用曲线",
        annotations=ToolAnnotations(
            title="[只读] 拉取调度预测与储能备用曲线",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "dispatch"),
    )
    @_offload
    def forecast_get_dispatch(
        point_id: str = "P001",
        horizon: HorizonLiteral = "day_ahead",
        domain: DomainLiteral = "all",
        max_rows: int = 96,
    ) -> dict[str, Any]:
        """[只读] 获取指定点位与尺度的最新 15 分钟调度预测曲线，含 P10/P50/P90 概率置信带与建议储能旋转备用裕度（storage_reserve_kw）。

        Args:
            point_id: 预测点位编号（如全站汇总 P001、风电 P002、气象站 P008）。
            horizon: 预测尺度：week_ahead（周前 672 点）、day_ahead（日前 96 点）、ultrashort（日内 16 点）。
            domain: 业务域：all / renewable / load / weather。
            max_rows: 返回明细行数上限（默认 96，上限 672；传 0 可仅看汇总指标）。
        """
        limit_n = max(0, min(672, int(max_rows)))

        def _load() -> dict[str, Any]:
            s = svc()
            kind = None if domain == "all" else _domain_to_kind(domain)
            run_id, rows = s.latest_dispatch_rows(point_id, horizon, kind=kind)
            qmap = s._load_point_quantile_map(point_id, horizon)
            enriched = s.enrich_dispatch_rows(rows, quantile_map=qmap) if rows else []
            summary = s.summarize_dispatch_series(enriched) if enriched else {}
            return _to_json_safe(
                {
                    "point_id": point_id,
                    "horizon": horizon,
                    "domain": domain,
                    "run_id": run_id,
                    "total_rows": len(enriched),
                    "returned_rows": min(len(enriched), limit_n),
                    "summary": summary,
                    "rows": enriched[:limit_n],
                }
            )

        return _cached_read(f"mcp:dispatch:{point_id}:{horizon}:{domain}:{limit_n}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_realtime_monitor",
        title="[只读] 查询四线预测监视与误差矩阵",
        annotations=ToolAnnotations(
            title="[只读] 查询四线预测监视与误差矩阵",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "monitor"),
    )
    @_offload
    def forecast_get_realtime_monitor(
        point_id: str = "P001",
        metric: str | None = None,
        window_mode: Literal["today", "day", "month", "year"] = "today",
        target_value: str | None = None,
        include_series: bool = False,
    ) -> dict[str, Any]:
        """[只读] 获取指定点位的「实时实测 + 日内 + 日前 + 周前」四线对比误差矩阵、80% 覆盖率与平均预测带宽。

        Args:
            point_id: 点位编号（如 P001、P002、P008）。
            metric: 可选指标列名（如 renewable_power_kw、pv_power_kw、wind_power_kw、load_kw、wind_speed_mps）。
            window_mode: 窗口模式：today / day / month / year。
            target_value: 指定日期或月份（如 2026-01-15 或 2026-01）；留空自动定位。
            include_series: 是否附带完整时间序列明细点（默认 False）。
        """

        def _load() -> dict[str, Any]:
            s = svc()
            payload = s.build_realtime_monitor_payload(
                point_id=point_id,
                metric=metric,
                window_mode=window_mode,
                target_value=target_value,
            )
            out = dict(payload)
            if not include_series:
                for key in ("series", "points", "timestamps"):
                    if isinstance(out.get(key), list):
                        out[f"{key}_count"] = len(out[key])
                        out[key] = out[key][:16]
            return _to_json_safe(out)

        return _cached_read(
            f"mcp:mon:{point_id}:{metric or ''}:{window_mode}:{target_value or ''}:{int(bool(include_series))}",
            _load,
        )

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_period_stats",
        title="[只读] 查询日/月/年周期电量与偏差统计",
        annotations=ToolAnnotations(
            title="[只读] 查询日/月/年周期电量与偏差统计",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "stats"),
    )
    @_offload
    def forecast_get_period_stats(
        point_id: str = "P001",
        granularity: GranularityLiteral = "day",
        target: str | None = None,
        metric: str = "renewable_power_kw",
        horizon: HorizonLiteral = "day_ahead",
    ) -> dict[str, Any]:
        """[只读] 按日、月或年粒度汇总预测电量（kWh）或气象均值与偏差趋势，适用于日报、月报与年报分析。

        Args:
            point_id: 点位编号（如 P001、P002、P003、P008）。
            granularity: 统计粒度：day / month / year。
            target: 目标日期/月份/年份（如 2026-01-15、2026-01、2026）；留空取最新可用周期。
            metric: 指标列名（如 renewable_power_kw / pv_power_kw / wind_power_kw / load_kw / wind_speed_mps）。
            horizon: 预测尺度（week_ahead / day_ahead / ultrashort）。
        """

        def _load() -> dict[str, Any]:
            s = svc()
            payload = s.build_period_stats_payload(
                point_id=point_id,
                granularity=granularity,
                target=target,
                metric=metric,
                horizon=horizon,
            )
            return _to_json_safe(payload)

        return _cached_read(f"mcp:stats:{point_id}:{granularity}:{target or ''}:{metric}:{horizon}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}list_models_and_runs",
        title="[只读] 查询模型台账与运行滚动日志",
        annotations=ToolAnnotations(
            title="[只读] 查询模型台账与运行滚动日志",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "audit"),
    )
    @_offload
    def forecast_list_models_and_runs(
        point_id: str | None = None,
        domain: DomainLiteral = "all",
        limit: int = 20,
    ) -> dict[str, Any]:
        """[只读] 查询已落盘模型台账（含 GBDT 标识、极地季相、80% 覆盖率与生效状态）、近期运行流水与滚动防退化审计日志。

        Args:
            point_id: 可选按点位过滤（如 P001）。
            domain: 可选按业务域过滤（all / weather / renewable / load）。
            limit: 每类台账返回上限（1~100，默认 20）。
        """
        lim = max(1, min(100, int(limit)))

        def _load() -> dict[str, Any]:
            s = svc()
            models = s.DB.list_models(point_id=point_id, limit=lim * 2)
            if domain != "all":
                models = [m for m in models if str(m.get("domain") or "").lower() == domain]
            slim_models = []
            for m in models[:lim]:
                item = dict(m)
                hp = item.get("hyperparams")
                if isinstance(hp, dict) and len(hp) > 8:
                    item["hyperparams"] = {k: hp[k] for k in ("strategy", "window_size", "season_phase", "forecaster_type") if k in hp}
                slim_models.append(item)
            runs = s.DB.list_runs(limit=lim, point_id=point_id)
            updates = s.DB.list_model_updates(limit=lim)
            if point_id:
                updates = [u for u in updates if u.get("point_id") == point_id]
            return _to_json_safe(
                {
                    "point_id": point_id,
                    "domain": domain,
                    "models": slim_models,
                    "recent_runs": runs[:lim],
                    "rolling_updates": updates[:lim],
                }
            )

        return _cached_read(f"mcp:models_runs:{point_id or ''}:{domain}:{lim}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}compare_nwp_sources",
        title="[只读] 多源 NWP 赛马与微气象校准评估",
        annotations=ToolAnnotations(
            title="[只读] 多源 NWP 赛马与微气象校准评估",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "weather"),
    )
    @_offload
    def forecast_compare_nwp_sources(
        point_id: str = "P008",
        horizon: HorizonLiteral = "day_ahead",
        metric: Literal["wind_speed_mps", "temperature_c", "solar_radiation_wm2"] = "wind_speed_mps",
        include_series: bool = False,
    ) -> dict[str, Any]:
        """[只读] 查询气象站 5 路公开 NWP 赛马精度排名、当前加权融合效果及本地微气象校准对比（不改写数据库权重）。

        Args:
            point_id: 气象站编号（如 P008 秦岭站自动气象站、P009 恩克斯堡岛北坡测风塔）。
            horizon: 预测尺度（week_ahead / day_ahead / ultrashort）。
            metric: 气象要素：wind_speed_mps（风速）、temperature_c（气温）、solar_radiation_wm2（太阳辐射）。
            include_series: 是否附带逐点曲线明细（默认 False，保持响应紧凑极速）。
        """

        def _load() -> dict[str, Any]:
            s = svc()
            nwp_cmp = s.build_nwp_compare_payload(point_id=point_id, horizon=horizon, metric=metric)
            micro = s.build_micro_weather_payload(point_id=point_id, horizon=horizon, metric=metric)
            if include_series:
                nwp_compact = dict(nwp_cmp)
                micro_compact = dict(micro)
            else:
                heavy = (
                    "series",
                    "timestamps",
                    "rows",
                    "points",
                    "observations",
                    "compare_series",
                    "models",
                    "actual_series",
                    "baseline_series",
                    "calibrated_series",
                    "chart",
                )
                nwp_compact = _strip_heavy_keys(dict(nwp_cmp), heavy)
                micro_compact = _strip_heavy_keys(dict(micro), heavy)
                # 若 micro_weather 下嵌套了 compare / data 大数组一并精简
                for nested_k in ("compare", "comparison", "hourly_matrix"):
                    if isinstance(micro_compact.get(nested_k), dict):
                        micro_compact[nested_k] = _strip_heavy_keys(dict(micro_compact[nested_k]), heavy)
                    elif isinstance(micro_compact.get(nested_k), list) and len(micro_compact[nested_k]) > 12:
                        micro_compact[f"{nested_k}_count"] = len(micro_compact[nested_k])
                        micro_compact.pop(nested_k, None)
            return _to_json_safe(
                {
                    "point_id": point_id,
                    "horizon": horizon,
                    "metric": metric,
                    "nwp_compare": nwp_compact,
                    "micro_weather": micro_compact,
                }
            )

        return _cached_read(f"mcp:nwp:{point_id}:{horizon}:{metric}:{int(bool(include_series))}", _load)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}compare_models",
        title="[只读] 五模型精度比武与概率区间评估",
        annotations=ToolAnnotations(
            title="[只读] 五模型精度比武与概率区间评估",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "evaluation"),
    )
    @_offload
    def forecast_compare_models(
        point_id: str = "P001",
        horizon: HorizonLiteral = "day_ahead",
        domain: DomainLiteral = "renewable",
        target_date: str | None = None,
        strategies: list[StrategyLiteral] | None = None,
        use_local_weather: bool | None = None,
        include_series: bool = False,
    ) -> dict[str, Any]:
        """[只读] 横向对比 5 套算法（含 GBDT）在历史实测段上的误差、最优权重、P10-P90 置信带与 80% 覆盖率（不写库）。

        Args:
            point_id: 点位编号（如 P001、P008）。
            horizon: 预测尺度（week_ahead / day_ahead / ultrashort）。
            domain: 业务域（renewable / load / weather / all）。
            target_date: 可选指定评价日期 YYYY-MM-DD；留空自动选择库内最新有实测日期。
            strategies: 可选指定参与比武的策略列表；留空默认全 5 套算法。
            use_local_weather: 可选覆盖微气象校准开关。
            include_series: 是否返回完整逐点曲线与散点数组（默认 False）。
        """
        strat_key = ",".join(strategies) if strategies else "all"

        def _load() -> dict[str, Any]:
            s = svc()
            result = s.compare_and_ensemble_models(
                point_id=point_id,
                horizon=horizon,
                domain=domain,
                object_id=None,
                strategies=list(strategies) if strategies else None,
                custom_weights=None,
                target_date=target_date,
                use_local_weather=use_local_weather,
            )
            out = dict(result)
            if not include_series:
                for heavy_k in ("validation_scatter", "validation_scatter_by_target", "residuals", "timestamps", "actual_series"):
                    if heavy_k in out:
                        if isinstance(out[heavy_k], list):
                            out[f"{heavy_k}_count"] = len(out[heavy_k])
                        out.pop(heavy_k, None)
                if isinstance(out.get("models"), list):
                    out["models"] = [
                        {k: v for k, v in m.items() if k not in {"series", "predictions", "residuals"}} if isinstance(m, dict) else m
                        for m in out["models"]
                    ]
                if isinstance(out.get("ensemble"), dict):
                    ens = dict(out["ensemble"])
                    if isinstance(ens.get("series"), list):
                        ens["series_count"] = len(ens["series"])
                        ens.pop("series", None)
                    out["ensemble"] = ens
            return _to_json_safe(out)

        return _cached_read(
            f"mcp:cmp:{point_id}:{horizon}:{domain}:{target_date or ''}:{strat_key}:{use_local_weather}:{int(bool(include_series))}",
            _load,
        )

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}list_runtime_logs",
        title="[只读] 列出按天运行日志文件",
        annotations=ToolAnnotations(
            title="[只读] 列出按天运行日志文件",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "runtime_log"),
    )
    @_offload
    def forecast_list_runtime_logs(
        date: str = "",
        filename: str = "",
    ) -> dict[str, Any]:
        """[只读] 列出 Forecast 预测平台按天滚动存储的运行日志文件清单，支持按日期（YYYY-MM-DD）和文件名子串过滤。

        Args:
            date: 可选日期过滤（如 2026-04-01），留空返回全部日期。
            filename: 可选文件名过滤关键字（不区分大小写），留空返回全部文件。
        """
        rlog = _resolve_runtime_logger(service)
        return _to_json_safe(rlog.list_files(date_str=str(date or "").strip(), name_filter=str(filename or "").strip()))

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}query_runtime_logs",
        title="[只读] 查询按天运行日志内容",
        annotations=ToolAnnotations(
            title="[只读] 查询按天运行日志内容",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "runtime_log"),
    )
    @_offload
    def forecast_query_runtime_logs(
        date: str = "",
        filename: str = "",
        keyword: str = "",
        level: str = "",
        limit: int = 200,
    ) -> dict[str, Any]:
        """[只读] 查询指定日期或日志文件中的按天运行日志内容，支持关键字、日志级别（INFO/WARNING/ERROR）与返回条数上限过滤。

        Args:
            date: 可选日期过滤（YYYY-MM-DD），未指定 filename 时自动定位该日最新文件。
            filename: 可选精确 .log 文件名或文件名子串过滤。
            keyword: 可选正文关键字过滤（不区分大小写）。
            level: 可选级别过滤（INFO / WARNING / ERROR），留空返回全部级别。
            limit: 返回日志条数上限（1~5000，默认 200）。
        """
        file_name_arg, name_filter_arg = _split_filename_filter(filename)
        norm_level = _normalize_query_level(level)
        max_n = max(1, min(5000, int(limit)))
        rlog = _resolve_runtime_logger(service)
        return _to_json_safe(
            rlog.read_logs(
                file_name=file_name_arg,
                date_str=str(date or "").strip(),
                name_filter=name_filter_arg,
                level=norm_level,
                keyword=str(keyword or "").strip(),
                limit=max_n,
            )
        )

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}get_runtime_log_retention",
        title="[只读] 获取运行日志保留策略",
        annotations=ToolAnnotations(
            title="[只读] 获取运行日志保留策略",
            readOnlyHint=True,
            destructiveHint=False,
            idempotentHint=True,
            openWorldHint=False,
        ),
        meta=_tool_meta("read", "runtime_log"),
    )
    @_offload
    def forecast_get_runtime_log_retention() -> dict[str, Any]:
        """[只读] 获取 Forecast 按天运行日志的当前保留天数策略、日志目录与默认保留天数。"""
        rlog = _resolve_runtime_logger(service)
        return _to_json_safe(rlog.get_config())

    # =========================================================================
    # 二、普通写库类 MCP Tool（1 个，显式标注 [写库]）
    # =========================================================================

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}run_prediction",
        title="[写库] 触发单点预测计算并入库",
        annotations=ToolAnnotations(
            title="[写库] 触发单点预测计算并入库",
            readOnlyHint=False,
            destructiveHint=False,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("write", "forecast_run"),
    )
    @_offload
    def forecast_run_prediction(
        point_id: str = "P001",
        domain: RunDomainLiteral = "renewable",
        horizon: HorizonLiteral = "day_ahead",
        model_id: str | None = None,
        use_local_weather: bool | None = None,
    ) -> dict[str, Any]:
        """[写库] 执行一次真实预测计算并持久化写入对应业务分库（weather.db / renewgen.db / load.db）。

        Args:
            point_id: 预测点位编号（如 P001、P002、P003、P008）。
            domain: 业务域：weather（气象）、renewable（新能源）或 load（负荷）。
            horizon: 预测尺度：week_ahead / day_ahead / ultrashort。
            model_id: 可选指定已落盘模型编号（如 MDL-xxxx）；留空自动选用当前域生效模型。
            use_local_weather: 可选覆盖微气象校准开关（True 启用 / False 关闭 / None 跟随站点配置）。
        """
        s = svc()
        known = {p["id"]: p for p in s.DB.list_points()}
        if point_id not in known:
            raise ValueError(f"未知点位编号: {point_id}")
        if not known[point_id].get("enabled"):
            raise ValueError(f"点位未启用: {point_id}")
        if model_id and s.DB.get_model(model_id) is None:
            raise ValueError(f"未知模型编号: {model_id}")

        kind = _domain_to_kind(domain)
        run_id = s.new_id("FC")
        s.DB.create_run(run_id, point_id, kind, horizon, "api", None, point_id, model_id=model_id)
        result = s.execute_run(
            run_id,
            point_id,
            kind,
            horizon,
            model_id=model_id,
            use_local_weather=use_local_weather,
            domain=domain,
        )
        s._HOT_CACHE.invalidate()
        return _to_json_safe(
            {
                "run_id": run_id,
                "point_id": point_id,
                "domain": domain,
                "horizon": horizon,
                "result": result,
            }
        )

    # =========================================================================
    # 三、高危写库 / 权重与模型变更类 MCP Tools（4 个，destructiveHint=True）
    # =========================================================================

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}optimize_nwp_weights",
        title="[高危写库] 重算并覆盖线上 NWP 融合权重",
        annotations=ToolAnnotations(
            title="[高危写库] 重算并覆盖线上 NWP 融合权重",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("high_risk_write", "weather_config"),
    )
    @_offload
    def forecast_optimize_nwp_weights(
        point_id: str = "P008",
        horizon: HorizonLiteral = "day_ahead",
    ) -> dict[str, Any]:
        """[高危写库 · 权重变更] 按历史实测 1/RMSE² 自动重算并覆盖线上多源 NWP 融合权重，将直接影响后续气象与风光负荷预测。

        Args:
            point_id: 气象站编号（如 P008 / P009）。
            horizon: 预测尺度（week_ahead / day_ahead / ultrashort）。
        """
        s = svc()
        opt_result = s.optimize_nwp_weights(point_id=point_id, horizon=horizon)
        s._HOT_CACHE.invalidate()
        return _to_json_safe(
            {
                "action": "nwp_weights_overwritten",
                "point_id": point_id,
                "horizon": horizon,
                "result": opt_result,
            }
        )

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}publish_ensemble",
        title="[高危写库] 发布多模型加权集成曲线至调度库",
        annotations=ToolAnnotations(
            title="[高危写库] 发布多模型加权集成曲线至调度库",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("high_risk_write", "dispatch_publish"),
    )
    @_offload
    def forecast_publish_ensemble(
        point_id: str = "P001",
        horizon: HorizonLiteral = "day_ahead",
        domain: DomainLiteral = "renewable",
        target_date: str | None = None,
        custom_weights: dict[str, float] | None = None,
        save_weights: bool = True,
    ) -> dict[str, Any]:
        """[高危写库 · 调度发布] 将 5 模型加权集成曲线正式发布入库（生成 ENS-* 运行并完成评价），将更新下游 EMS 读取的最新预测曲线。

        Args:
            point_id: 点位编号（如 P001）。
            horizon: 预测尺度（week_ahead / day_ahead / ultrashort）。
            domain: 业务域（renewable / load / weather / all）。
            target_date: 可选指定评价日期 YYYY-MM-DD；留空自动选择库内最新实测日期。
            custom_weights: 可选自定义模型权重字典（如 {"gbdt_tree": 0.5, "hybrid_ridge": 0.5}）；留空自动定权。
            save_weights: 是否同步将本次权重持久化为该点位默认集成权重（默认 True）。
        """
        s = svc()
        result = s.compare_and_ensemble_models(
            point_id=point_id,
            horizon=horizon,
            domain=domain,
            object_id=None,
            strategies=None,
            custom_weights=custom_weights,
            target_date=target_date,
            use_local_weather=None,
        )
        if not result.get("has_data") or not (result.get("ensemble") or {}).get("series"):
            raise ValueError("该时段暂无有效对比实测数据，无法发布加权集成")
        if save_weights and isinstance(result.get("weights"), dict) and result["weights"]:
            s.DB.save_ensemble_weights(point_id, horizon, domain, result["weights"])
            s.DB.save_settings({s.ensemble_weight_key(point_id, horizon, domain): result["weights"]})
        run_id = s.new_id("ENS")
        kind = s.resolve_domain_kind(domain, None) or "combined"
        s.DB.create_run(run_id, point_id, kind, horizon, "api", object_id=point_id)
        ens_rows = [{**row, "source": "多模型加权平均集成"} for row in result["ensemble"]["series"]]
        s.DB.save_forecast_rows(run_id, point_id, horizon, ens_rows, kind, "多模型加权平均集成", "weighted_ensemble")
        evaluation = s.evaluate_run(run_id)
        s._HOT_CACHE.invalidate()
        return _to_json_safe(
            {
                "action": "ensemble_published",
                "published_run_id": run_id,
                "point_id": point_id,
                "horizon": horizon,
                "domain": domain,
                "weights": result.get("weights"),
                "published_rows": len(ens_rows),
                "evaluation": evaluation,
            }
        )

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}train_model",
        title="[高危写库] 训练新模型并切换线上生效版本",
        annotations=ToolAnnotations(
            title="[高危写库] 训练新模型并切换线上生效版本",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("high_risk_write", "model_lifecycle"),
    )
    @_offload
    def forecast_train_model(
        point_id: str = "P001",
        domain: RunDomainLiteral = "renewable",
        horizon: HorizonLiteral = "day_ahead",
        strategy: StrategyLiteral = "gbdt_tree",
        window_days: int = 30,
        mode: Literal["offline", "rolling"] = "offline",
        use_local_weather: bool | None = None,
        guard_mode: GuardModeLiteral | None = None,
    ) -> dict[str, Any]:
        """[高危写库 · 模型切换] 离线或滚动训练预测模型（支持 5 套策略含 GBDT），落盘 JSON 并可能替换当前业务域线上生效模型。

        Args:
            point_id: 目标点位编号（如 P001、P008）。
            domain: 业务域：weather / renewable / load。
            horizon: 预测尺度：week_ahead / day_ahead / ultrashort。
            strategy: 算法策略：hybrid_ridge / ridge_baseline / seasonal_persistence / nonlinear_boost / gbdt_tree。
            window_days: 训练窗口天数（7~365，按每天 96 个 15 分钟点换算）。
            mode: 训练模式：offline（离线重训）或 rolling（滚动修正）。
            use_local_weather: 可选覆盖微气象校准开关。
            guard_mode: 滚动模式下的守卫策略：anti_degrade（误差劣化超 5% 自动保旧）或 always_activate。
        """
        s = svc()
        days = max(7, min(365, int(window_days)))
        kind = _domain_to_kind(domain)
        result = s.train_model(
            point_id=point_id,
            target_kind=kind,
            horizon=horizon,
            mode=mode,
            window_size=days * 96,
            object_id=None,
            strategy=strategy,
            use_local_weather=use_local_weather,
            domain=domain,
            guard_mode=guard_mode,
        )
        s._HOT_CACHE.invalidate()
        return _to_json_safe({"strategy": strategy, **result})

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}run_rolling_update",
        title="[高危写库] 触发跨季批量自动滚动重训",
        annotations=ToolAnnotations(
            title="[高危写库] 触发跨季批量自动滚动重训",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("high_risk_write", "model_lifecycle"),
    )
    @_offload
    def forecast_run_rolling_update(
        point_ids: list[str] | None = None,
        domain: RunDomainLiteral | None = None,
        horizon: HorizonLiteral | None = None,
        guard_mode: GuardModeLiteral | None = None,
        force: bool = True,
    ) -> dict[str, Any]:
        """[高危写库 · 批量重训] 对指定点位或全站生效模型执行跨季滚动重训，默认启用防退化守卫（误差劣化超 5% 自动保旧）并受并发锁保护。

        Args:
            point_ids: 可选限定更新的点位列表（如 ["P001"]）；留空则覆盖全站所有已激活模型。
            domain: 可选限定业务域（weather / renewable / load）。
            horizon: 可选限定预测尺度（week_ahead / day_ahead / ultrashort）。
            guard_mode: 可选覆盖守卫模式（anti_degrade / always_activate）。
            force: 是否忽略时间间隔立即执行（默认 True）。
        """
        s = svc()
        res = s.run_auto_rolling_updates(
            force=bool(force),
            point_ids=[str(x) for x in point_ids] if point_ids else None,
            domain=domain,
            horizon=horizon,
            guard_mode_override=guard_mode,
        )
        return _to_json_safe(res)

    @mcp.tool(
        name=f"{TOOL_MODULE_PREFIX}set_runtime_log_retention",
        title="[高危写库] 设置运行日志保留天数并清理过期日志",
        annotations=ToolAnnotations(
            title="[高危写库] 设置运行日志保留天数并清理过期日志",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        meta=_tool_meta("high_risk_write", "runtime_log"),
    )
    @_offload
    def forecast_set_runtime_log_retention(retention_days: int) -> dict[str, Any]:
        """[高危写库 · 日志清理] 设置 Forecast 按天运行日志保留天数（1..3650）并立即扫描删除已过期的 .log 文件。

        Args:
            retention_days: 日志保留天数，必须为 1 到 3650 之间的整数。
        """
        days = _parse_retention_days(retention_days)
        rlog = _resolve_runtime_logger(service)
        cfg = rlog.set_retention_days(days)
        cleanup = rlog.cleanup_expired(force=True)
        return _to_json_safe(
            {
                **cfg,
                "cleanup": cleanup,
                "removed_files": cleanup.get("removed_files", 0),
                "freed_bytes": cleanup.get("freed_bytes", 0),
            }
        )

    # =========================================================================
    # 四、MCP Resources（只读结构化资源）
    # =========================================================================

    @mcp.resource(
        "forecast://health",
        name="forecast_health",
        title="平台三库健康与配置快照",
        description="返回 renewgen.db / load.db / weather.db 三库路径、Schema 版本、表行数、极地季相及自动滚动配置。",
        mime_type="application/json",
    )
    @_offload
    def resource_health() -> str:
        return _json_dumps(forecast_get_system_health._sync_fn())

    @mcp.resource(
        "forecast://points",
        name="forecast_points",
        title="全站预测点位注册台账",
        description="返回气象、新能源、负荷全部预测点位的装机、额定负荷、经纬度与启用状态。",
        mime_type="application/json",
    )
    @_offload
    def resource_points() -> str:
        return _json_dumps(forecast_list_points._sync_fn(domain="all", enabled_only=False))

    @mcp.resource(
        "forecast://rolling-status",
        name="forecast_rolling_status",
        title="定时自动滚动更新状态",
        description="返回定时自动滚动更新配置（周期/窗口/防退化守卫）及最近 15 条滚动审计记录。",
        mime_type="application/json",
    )
    @_offload
    def resource_rolling_status() -> str:
        def _load() -> str:
            s = svc()
            return _json_dumps(
                {
                    "config": s.get_auto_rolling_config(),
                    "recent_updates": s.DB.list_model_updates(15),
                }
            )

        return _cached_read("mcp:res:rolling", _load)

    @mcp.resource(
        "forecast://dispatch/{point_id}/{horizon}",
        name="forecast_dispatch_curve",
        title="指定点位与尺度最新调度曲线",
        description="读取指定点位（如 P001）与尺度（week_ahead/day_ahead/ultrashort）的最新 15 分钟调度预测与储能备用摘要。",
        mime_type="application/json",
    )
    @_offload
    def resource_dispatch(point_id: str, horizon: str) -> str:
        h: HorizonLiteral = horizon if horizon in {"week_ahead", "day_ahead", "ultrashort"} else "day_ahead"
        return _json_dumps(forecast_get_dispatch._sync_fn(point_id=point_id, horizon=h, domain="all", max_rows=96))

    @mcp.resource(
        "forecast://models/{domain}",
        name="forecast_domain_models",
        title="按业务域查看模型台账",
        description="读取指定业务域（weather / renewable / load / all）的模型台账与近期滚动记录。",
        mime_type="application/json",
    )
    @_offload
    def resource_models(domain: str) -> str:
        d: DomainLiteral = domain if domain in {"weather", "renewable", "load", "all"} else "all"
        return _json_dumps(forecast_list_models_and_runs._sync_fn(point_id=None, domain=d, limit=30))

    # =========================================================================
    # 五、MCP Prompts（内置极地调度与运维提示词模板）
    # =========================================================================

    @mcp.prompt(
        name=f"{TOOL_MODULE_PREFIX}daily_dispatch_briefing",
        title="生成秦岭站次日源荷与储能备用调度简报",
        description="结合日前 96 点预测、P10-P90 置信带与建议储能旋转备用裕度，生成值班调度简报。",
    )
    def prompt_daily_dispatch_briefing(point_id: str = "P001", horizon: str = "day_ahead") -> str:
        return (
            f"请作为南极秦岭站微电网调度分析员，针对点位 `{point_id}`（尺度 `{horizon}`）生成一份简明中文调度简报：\n"
            f"1. 调用 `forecast_get_system_health` 确认当前南极季相（极昼/极夜/过渡季）与数据库健康；\n"
            f"2. 调用 `forecast_get_dispatch(point_id='{point_id}', horizon='{horizon}')` 获取新能源出力、负荷、P10/P50/P90 置信带及建议储能旋转备用 `storage_reserve_kw`；\n"
            f"3. 提炼光伏峰值、风电峰值、负荷峰值、最大储能备用缺口时段与风险边界；\n"
            f"4. 给出明确的储能充放电预留与柴油机热备用操作建议。"
        )

    @mcp.prompt(
        name=f"{TOOL_MODULE_PREFIX}accuracy_diagnosis_report",
        title="单点多模型精度与 NWP 赛马诊断报告",
        description="自动比武 5 套算法、核查四线误差矩阵并评估 NWP 融合与微气象校准增益。",
    )
    def prompt_accuracy_diagnosis_report(
        point_id: str = "P001",
        weather_point_id: str = "P008",
        domain: str = "renewable",
    ) -> str:
        return (
            f"请对点位 `{point_id}`（业务域 `{domain}`）及关联气象站 `{weather_point_id}` 做一次完整预测精度诊断：\n"
            f"1. 调用 `forecast_get_realtime_monitor(point_id='{point_id}')` 检查日内/日前/周前误差收敛、80% 覆盖率与预测带宽；\n"
            f"2. 调用 `forecast_compare_models(point_id='{point_id}', domain='{domain}')` 对比 5 套算法（含 GBDT）与最优权重；\n"
            f"3. 调用 `forecast_compare_nwp_sources(point_id='{weather_point_id}')` 检查 5 路公开 NWP 赛马排名及本地微气象校准增益；\n"
            f"4. 给出是否需要执行高危写操作（`forecast_train_model` / `forecast_publish_ensemble` / `forecast_optimize_nwp_weights`）的明确建议。"
        )

    @mcp.prompt(
        name=f"{TOOL_MODULE_PREFIX}seasonal_rolling_audit",
        title="跨季自动滚动更新与防退化审计报告",
        description="核查极昼/极夜切换期的自动滚动训练日志、防退化保旧拦截记录与生效模型健康度。",
    )
    def prompt_seasonal_rolling_audit() -> str:
        return (
            "请生成一份南极站预测模型跨季滚动更新审计报告：\n"
            "1. 读取资源 `forecast://rolling-status` 或调用 `forecast_list_models_and_runs(limit=30)`；\n"
            "2. 核查当前自动滚动周期、窗口天数与防退化守卫状态；\n"
            "3. 汇总近期已切新版与触发 `防退化保旧`（kept_previous）的点位清单及新旧 MAE 对比；\n"
            "4. 判断哪些点位需要补充实测样本或在人工确认后触发 `forecast_run_rolling_update`。"
        )

    return mcp


def build_streamable_http_app(mcp: FastMCP) -> Starlette:
    """构建官方 Streamable HTTP ASGI 应用，同时挂载 `/mcp` 与 `/api/mcp` 两个路径。"""
    app = mcp.streamable_http_app()
    primary_route = next((r for r in app.routes if isinstance(r, Route) and r.path == mcp.settings.streamable_http_path), None)
    if primary_route is not None:
        existing_paths = {getattr(r, "path", None) for r in app.routes}
        if "/api/mcp" not in existing_paths:
            app.routes.append(Route("/api/mcp", endpoint=primary_route.endpoint))
        if "/mcp" not in existing_paths:
            app.routes.append(Route("/mcp", endpoint=primary_route.endpoint))
    return app


class StreamableHTTPBridge:
    """将官方 FastMCP Streamable HTTP ASGI 应用桥接到同步 HTTP 服务（如 serve_web.py）。

    通过独立后台 asyncio 事件循环维护官方 `StreamableHTTPSessionManager` 完整生命周期，
    使主 Web 服务可在同端口直接响应 `POST/GET/DELETE /mcp` 与 `/api/mcp`，共享同一数据库与缓存。
    """

    def __init__(
        self,
        service: Any | None = None,
        *,
        stateless_http: bool = True,
        json_response: bool = True,
    ) -> None:
        self.mcp = create_mcp_server(
            service=service,
            stateless_http=stateless_http,
            json_response=json_response,
            log_level="WARNING",
        )
        self.app = build_streamable_http_app(self.mcp)
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._ready = threading.Event()
        self._stop_future: asyncio.Future[None] | None = None
        self._startup_error: BaseException | None = None
        self._lock = threading.Lock()

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._ready.clear()
            self._startup_error = None
            self._thread = threading.Thread(
                target=self._run_loop,
                name="forecast-mcp-asgi",
                daemon=True,
            )
            self._thread.start()
        self._ready.wait(timeout=15.0)
        if self._startup_error is not None:
            raise RuntimeError(f"MCP Streamable HTTP 桥接启动失败: {self._startup_error}") from self._startup_error

    def _run_loop(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop

        async def _lifecycle() -> None:
            self._stop_future = loop.create_future()
            try:
                async with self.mcp.session_manager.run():
                    self._ready.set()
                    await self._stop_future
            except BaseException as exc:  # pragma: no cover - 启动兜底
                self._startup_error = exc
                self._ready.set()

        try:
            loop.run_until_complete(_lifecycle())
        finally:
            loop.close()

    def handle_request(
        self,
        *,
        method: str,
        path: str,
        query_string: str,
        headers: list[tuple[str, str]],
        body: bytes,
        client: tuple[str, int] = ("127.0.0.1", 0),
        server: tuple[str, int] | None = None,
        timeout: float = 120.0,
    ) -> tuple[int, list[tuple[str, str]], bytes]:
        """在后台事件循环中以完整 ASGI 规范执行一次 Streamable HTTP 请求。"""
        self.start()
        assert self._loop is not None
        effective_server = server if server is not None else (app_config.get_host(), app_config.get_port("web"))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("utf-8"),
            "query_string": query_string.encode("utf-8"),
            "headers": [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in headers],
            "client": client,
            "server": effective_server,
        }

        async def _invoke() -> tuple[int, list[tuple[str, str]], bytes]:
            sent_body = False
            status_code = 500
            resp_headers: list[tuple[str, str]] = []
            chunks: list[bytes] = []

            async def receive() -> dict[str, Any]:
                nonlocal sent_body
                if not sent_body:
                    sent_body = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return {"type": "http.disconnect"}

            async def send(message: dict[str, Any]) -> None:
                nonlocal status_code, resp_headers
                msg_type = message.get("type")
                if msg_type == "http.response.start":
                    status_code = int(message.get("status", 200))
                    resp_headers = [
                        (k.decode("latin-1"), v.decode("latin-1"))
                        for k, v in message.get("headers", [])
                    ]
                elif msg_type == "http.response.body":
                    chunk = message.get("body", b"")
                    if chunk:
                        chunks.append(bytes(chunk))

            await self.app(scope, receive, send)
            return status_code, resp_headers, b"".join(chunks)

        fut = asyncio.run_coroutine_threadsafe(_invoke(), self._loop)
        return fut.result(timeout=timeout)

    def close(self) -> None:
        with self._lock:
            loop = self._loop
            stop_future = self._stop_future
            thread = self._thread
        if loop is not None and stop_future is not None and not stop_future.done():
            loop.call_soon_threadsafe(stop_future.set_result, None)
        if thread is not None and thread.is_alive():
            thread.join(timeout=5.0)
        ex = getattr(self.mcp, "_forecast_executor", None)
        if ex is not None:
            try:
                ex.shutdown(wait=False)
            except Exception:
                pass


def _maybe_daemonize(
    service_name: str,
    *,
    script: Path | None = None,
    module: str | None = None,
    argv: list[str],
    cwd: Path,
    log_dir: Path,
    url_hint: str = "",
) -> tuple[bool, list[str]]:
    """优先调用上级公共 web_daemon.py，缺失时平滑回退到前台运行。"""
    import importlib.util

    project_root = Path(__file__).resolve().parents[2]
    for candidate in (project_root.parent / "web_daemon.py", project_root / "web_daemon.py"):
        if candidate.is_file():
            mod_key = "_codex_web_daemon"
            mod = sys.modules.get(mod_key)
            cached = getattr(mod, "__file__", None) if mod is not None else None
            if mod is None or not cached or Path(cached).resolve() != candidate.resolve():
                spec = importlib.util.spec_from_file_location(mod_key, candidate)
                if spec is not None and spec.loader is not None:
                    loaded = importlib.util.module_from_spec(spec)
                    sys.modules[mod_key] = loaded
                    spec.loader.exec_module(loaded)
                    mod = loaded
            fn = getattr(mod, "maybe_daemonize", None)
            if callable(fn):
                return fn(
                    service_name,
                    script=script,
                    module=module,
                    argv=argv,
                    cwd=cwd,
                    log_dir=log_dir,
                    url_hint=url_hint,
                )
    cleaned = [tok for tok in argv if tok not in {"--daemon", "--background", "--foreground"}]
    return False, cleaned


def main(argv: list[str] | None = None, *, daemon_script: Path | None = None) -> None:
    """命令行启动官方 MCP Server（默认推荐 Streamable HTTP，同时支持 /mcp 与 /api/mcp）。"""
    global _DEFAULT_SERVICE
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    parser = argparse.ArgumentParser(description="南极考察站高比例新能源预测平台 · 官方 MCP Server")
    app_config.add_config_arguments(parser, service="mcp")
    parser.add_argument(
        "--transport",
        choices=("streamable-http", "stdio", "sse"),
        default="streamable-http",
        help="MCP 传输协议（默认推荐 streamable-http，同时兼容 stdio 与 sse）",
    )
    parser.add_argument(
        "--stateful",
        action="store_true",
        help="Streamable HTTP 启用有状态 Mcp-Session-Id 会话模式（默认无状态以兼容网关直连）",
    )
    parser.add_argument(
        "--sse-response",
        action="store_true",
        help="Streamable HTTP 改用 text/event-stream SSE 响应格式（默认 application/json）",
    )
    parser.add_argument(
        "--log-level",
        choices=("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"),
        default="WARNING",
        help="服务端日志级别（默认 WARNING）",
    )
    parser.add_argument(
        "--daemon",
        "--background",
        dest="daemon",
        action="store_true",
        help="仅 HTTP/SSE 网络传输模式有效：强制转入后台脱离终端运行",
    )
    parser.add_argument(
        "--foreground",
        dest="foreground",
        action="store_true",
        help="强制留在前台运行（便于控制台调试）",
    )
    args = parser.parse_args(raw_argv)
    if args.port == 0:
        cfg = app_config.configure(
            workspace=getattr(args, "workspace", None),
            runtime=getattr(args, "runtime", None),
            scene=getattr(args, "scene", None),
            host=getattr(args, "host", None),
            port=None,
            service="mcp",
        )
        mcp_port = 0
    else:
        cfg = app_config.apply_cli_config(args, service="mcp")
        mcp_port = cfg.get_port("mcp")
    mcp_host = cfg.host

    # 仅 HTTP/SSE 网络传输模式允许转后台，stdio 模式严禁脱离控制台
    if args.transport != "stdio":
        project_root = Path(__file__).resolve().parents[2]
        url_hint = f"http://{mcp_host}:{mcp_port}/mcp" if mcp_port else f"http://{mcp_host}/mcp"
        daemonized, _ = _maybe_daemonize(
            "forecast_mcp",
            script=daemon_script,
            module=None if daemon_script is not None else "forecast_pipeline.mcp_server",
            argv=raw_argv,
            cwd=project_root,
            log_dir=project_root / "logs",
            url_hint=url_hint,
        )
        if daemonized:
            return
    _DEFAULT_SERVICE = None

    logging.basicConfig(
        stream=sys.stderr,
        level=getattr(logging, args.log_level, logging.WARNING),
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )

    server = create_mcp_server(
        host=mcp_host,
        port=mcp_port,
        stateless_http=not args.stateful,
        json_response=not args.sse_response,
        log_level=args.log_level,
    )
    if args.transport == "streamable-http":
        app = build_streamable_http_app(server)
        uvicorn.run(app, host=mcp_host, port=mcp_port, log_level=args.log_level.lower())
    else:
        server.run(transport=args.transport)


if __name__ == "__main__":
    main()
