"""初始化南极新能源预测三大专业 SQLite3 数据库（renewgen.db / load.db / weather.db）并注册 RTDB Native 目录。

Usage:
    python scripts/init_forecast_db.py
    python scripts/init_forecast_db.py --reset
    python scripts/init_forecast_db.py --renewgen-db ... --load-db ... --weather-db ...
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline.storage import (
    DEFAULT_LOAD_DB_PATH,
    DEFAULT_RENEWGEN_DB_PATH,
    DEFAULT_WEATHER_DB_PATH,
    ForecastDB,
    seed_from_demo_csv,
)


def _unlink_db_with_sidecars(path: Path) -> None:
    if path.exists():
        path.unlink()
    for suffix in ("-wal", "-shm"):
        sidecar = Path(f"{path}{suffix}")
        if sidecar.exists():
            sidecar.unlink()


def main() -> None:
    parser = argparse.ArgumentParser(description="Initialize the split forecast SQLite3 + RTDB databases")
    parser.add_argument("--db", default=None, help="可选单路径前缀（兼容旧参数）")
    parser.add_argument("--renewgen-db", default=str(DEFAULT_RENEWGEN_DB_PATH))
    parser.add_argument("--load-db", default=str(DEFAULT_LOAD_DB_PATH))
    parser.add_argument("--weather-db", default=str(DEFAULT_WEATHER_DB_PATH))
    parser.add_argument("--reset", action="store_true", help="重建三大 SQLite3 数据库文件")
    args = parser.parse_args()

    if args.db:
        db = ForecastDB(Path(args.db))
    else:
        db = ForecastDB(
            renewgen_path=Path(args.renewgen_db),
            load_path=Path(args.load_db),
            weather_path=Path(args.weather_db),
        )
    if args.reset:
        for p in db.db_paths.values():
            _unlink_db_with_sidecars(p)
    db.initialize()
    db.seed_defaults()
    rows = seed_from_demo_csv(db, ROOT / "demo_week_ahead_forecast.csv")
    print("initialized databases:", {k: str(v) for k, v in db.db_paths.items()})
    print(f"seeded forecast rows: {rows}")
    print(db.health())


if __name__ == "__main__":
    main()
