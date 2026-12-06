"""Local integration layer for weather, renewable generation and load forecasts."""

from __future__ import annotations

from typing import Any

from . import config
from .config import BaseRuntimeConfig, RuntimeConfig, configure, get_config
from .pipeline import IntegratedForecastPipeline
from .providers import OpenMeteoProvider
from .storage import ForecastDB, seed_from_demo_csv

__all__ = [
    "config",
    "BaseRuntimeConfig",
    "RuntimeConfig",
    "configure",
    "get_config",
    "IntegratedForecastPipeline",
    "OpenMeteoProvider",
    "ForecastDB",
    "seed_from_demo_csv",
    "create_mcp_server",
    "build_streamable_http_app",
    "StreamableHTTPBridge",
    "ForecastAIHarness",
]


def __getattr__(name: str) -> Any:
    """惰性导出 MCP Server 与 AI Harness 接口，避免轻量环境强依赖 mcp。"""
    if name in {"create_mcp_server", "build_streamable_http_app", "StreamableHTTPBridge"}:
        from . import mcp_server

        return getattr(mcp_server, name)
    if name == "ForecastAIHarness":
        from .ai_harness import ForecastAIHarness

        return ForecastAIHarness
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
