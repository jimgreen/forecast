"""Forecast 按天运行日志文件、90 天清理与检索回归测试。"""
from __future__ import annotations

from datetime import datetime, timedelta
from pathlib import Path
import tempfile
import unittest

from forecast_pipeline.runtime_log import configure_runtime_logger, render_runtime_log_viewer_html


class ForecastRuntimeLogTests(unittest.TestCase):
    def test_daily_log_and_90d_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            log_dir = Path(tmp) / "logs"
            rlog = configure_runtime_logger(log_dir)
            self.assertEqual(rlog.get_retention_days(), 90)
            rlog.log("WARNING", "nwp", "source_fetch_failed", "NWP 拉取失败")
            rlog.log("ERROR", "scheduler", "schedule_point_failed", "定时预测点位失败")

            old_day = (datetime.now() - timedelta(days=92)).strftime("%Y%m%d")
            old_file = log_dir / f"forecast-runtime-{old_day}.log"
            old_file.write_text("2025-01-01 00:00:00.000 [ERROR] [nwp] [old] expired\n", encoding="utf-8")

            res = rlog.read_logs(log_type="nwp", keyword="拉取失败")
            self.assertEqual(res["matched_lines"], 1)
            self.assertEqual(res["items"][0]["level"], "WARNING")

            cleaned = rlog.cleanup_expired(force=True)
            self.assertEqual(cleaned["removed_files"], 1)
            self.assertFalse(old_file.exists())

            html_doc = render_runtime_log_viewer_html(module_title="Forecast 运行日志", api_prefix="/api/runtime-logs")
            self.assertIn("/api/runtime-logs", html_doc)


if __name__ == "__main__":
    unittest.main()
