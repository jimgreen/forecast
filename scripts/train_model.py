"""Run an offline or rolling model update without starting the HMI.

Examples:
    python scripts/train_model.py --point P001 --kind combined --horizon day_ahead
    python scripts/train_model.py --workspace D:\\codex\\workspace --runtime realtime --scene qinling --point P001
    python scripts/train_model.py --point P001 --kind energy --mode rolling --window-size 672
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from forecast_pipeline import config as app_config  # noqa: E402


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Train or roll the local forecast model")
    app_config.add_config_arguments(parser)
    parser.add_argument("--point", default=None)
    parser.add_argument("--kind", choices=("weather", "energy", "combined"), default="combined")
    parser.add_argument("--horizon", choices=("hour_ahead", "ultrashort", "day_ahead", "week_ahead"), default="day_ahead")
    parser.add_argument("--mode", choices=("offline", "rolling"), default="offline")
    parser.add_argument("--window-size", type=int, default=None)
    args = parser.parse_args(argv)

    # 先应用命令行指定的 workspace/scene，再加载并初始化业务服务与三库连接
    app_config.apply_cli_config(args)
    import serve_web  # noqa: E402

    serve_web.init_database()
    result = serve_web.train_model(args.point, args.kind, args.horizon, args.mode, args.window_size)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
