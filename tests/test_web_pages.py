from __future__ import annotations

import importlib.util
import threading
from pathlib import Path
from urllib.request import urlopen

from forecast_pipeline import storage


WEB = Path(__file__).parents[1] / "web"


def test_unified_workbench_shell_and_assets_exist() -> None:
    index_html = (WEB / "index.html").read_text(encoding="utf-8")
    required_assets = [
        "ui-theme.css",
        "workbench.css",
        "ui-i18n.js",
        "layout-resizer.js",
        "routes.js",
        "charts.js",
        "analysis.js",
        "query.js",
        "views-home.js",
        "views-datasources.js",
        "views-modeling.js",
        "views-monitor.js",
        "views-stats.js",
        "views-eval-admin.js",
        "app.js",
    ]
    for asset in required_assets:
        assert (WEB / asset).is_file(), f"missing asset: {asset}"
        assert f"/web/{asset}" in index_html, f"index.html missing reference: {asset}"


def test_theme_presets_and_i18n_languages_complete() -> None:
    theme_css = (WEB / "ui-theme.css").read_text(encoding="utf-8")
    i18n_js = (WEB / "ui-i18n.js").read_text(encoding="utf-8")
    for theme in ("ocean-slate", "precision-dark", "sci-fi-cyan", "minimalist-light", "arctic-frost", "slate-daylight"):
        assert f'[data-theme="{theme}"]' in theme_css
    for lang in ("zh-CN", "en-US", "ru-RU"):
        assert f'"{lang}"' in i18n_js


def test_all_main_routes_served_by_backend(tmp_path, monkeypatch=None) -> None:
    orig_path = storage.DEFAULT_DB_PATH
    storage.DEFAULT_DB_PATH = tmp_path / "web_routes.db"
    try:
        spec = importlib.util.spec_from_file_location("routes_check_web", Path(__file__).parents[1] / "scripts/serve_web.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        server = module.ThreadingHTTPServer(("127.0.0.1", 0), module.Handler)
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            main_paths = [
                "/",
                "/system",
                "/data-sources/overview",
                "/data-sources/nwp/overview",
                "/data-sources/nwp",
                "/data-sources/micro/overview",
                "/data-sources/micro",
                "/data-sources/history/overview",
                "/data-sources/history",
                "/points/overview",
                "/points",
                "/training/overview",
                "/training",
                "/launch/overview",
                "/launch",
                "/realtime-monitor/overview",
                "/realtime-monitor",
                "/stats/overview",
                "/stats",
                "/evaluation/overview",
                "/evaluation",
                "/settings",
                "/logs",
            ]
            for route_path in main_paths:
                with urlopen(base + route_path) as resp:
                    assert resp.status == 200
                    body = resp.read().decode("utf-8")
                    assert "workbench-shell" in body
        finally:
            server.shutdown()
            server.server_close()
            worker.join()
    finally:
        storage.DEFAULT_DB_PATH = orig_path
