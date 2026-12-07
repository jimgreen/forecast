"""启动南极考察站高比例新能源预测平台官方 MCP Server。

默认推荐 Streamable HTTP（同时开放 POST/GET/DELETE /mcp 与 /api/mcp）：
    python scripts/run_mcp_server.py --host 127.0.0.1 --port 18766
    python scripts/run_mcp_server.py --workspace D:\\codex\\workspace --runtime realtime --scene qinling

也兼容本地 stdio 客户端：
    python scripts/run_mcp_server.py --transport stdio
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from forecast_pipeline.mcp_server import main  # noqa: E402


if __name__ == "__main__":
    main(daemon_script=Path(__file__).resolve())
