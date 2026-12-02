from __future__ import annotations

import importlib.util
import threading
from pathlib import Path
from urllib.request import urlopen

from forecast_pipeline import storage


WEB = Path(__file__).parents[1] / "web"

ALL_14_THEMES = (
    "ocean-slate",
    "precision-dark",
    "sci-fi-cyan",
    "sci-fi-purple",
    "sci-fi-matrix",
    "nord-dark",
    "industrial-amber",
    "glassmorphism",
    "minimalist-light",
    "arctic-frost",
    "slate-daylight",
    "warm-paper",
    "bento-grid",
    "editorial",
)


def test_scada_aligned_web_directory_and_assets_exist() -> None:
    index_html = (WEB / "portal" / "index.html").read_text(encoding="utf-8")
    required_assets = [
        "assets/qinling-hero.jpg",
        "shared/ui-theme.css",
        "shared/ui-i18n.js",
        "shared/layout-resizer.js",
        "shared/charts.js",
        "shared/analysis.js",
        "shared/query.js",
        "portal/portal.css",
        "portal/routes.js",
        "portal/app.js",
        "views/screen.js",
        "views/home.js",
        "views/datasources.js",
        "views/modeling.js",
        "views/monitor.js",
        "views/stats.js",
        "views/eval-admin.js",
    ]
    for asset in required_assets:
        assert (WEB / asset).is_file(), f"missing SCADA-layered asset: {asset}"
        assert f"/web/{asset}" in index_html, f"portal/index.html missing reference: {asset}"
    for marker in ("cockpit-backdrop", "cockpit-corners", "bridge-crest", "uiThemeSwatchGrid", "sidebarHealth"):
        assert marker in index_html, f"portal/index.html missing SCADA marker: {marker}"


def test_theme_presets_i18n_and_draggable_curve_editor_complete() -> None:
    theme_css = (WEB / "shared" / "ui-theme.css").read_text(encoding="utf-8")
    i18n_js = (WEB / "shared" / "ui-i18n.js").read_text(encoding="utf-8")
    charts_js = (WEB / "shared" / "charts.js").read_text(encoding="utf-8")
    ds_js = (WEB / "views" / "datasources.js").read_text(encoding="utf-8")

    for theme in ALL_14_THEMES:
        assert f'[data-theme="{theme}"]' in theme_css
    for lang in ("zh-CN", "en-US", "ru-RU"):
        assert f'"{lang}"' in i18n_js
    assert "renderEditableSeriesChart" in charts_js
    assert "mountCurveEditor" in ds_js
    assert "/api/nwp-forecasts" in ds_js
    assert "/api/weather-observations" in ds_js
    assert "/api/energy-measurements" in ds_js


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
                "/screen",
                "/home",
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
                    assert "bridge-crest" in body
                    assert "manualMenuBtn" in body

            # 校验软件说明书在线浏览与 HTML / PDF 附件下载接口
            with urlopen(base + "/docs/manual") as resp:
                assert resp.status == 200
                assert "text/html" in (resp.headers.get("Content-Type") or "")
                manual_html = resp.read().decode("utf-8")
                assert "软件使用与技术说明书" in manual_html
                assert "项目背景、设计目的与产品特征" in manual_html
                assert "项目总结" in manual_html
                assert manual_html.count("data:image/png;base64,") >= 30

            with urlopen(base + "/api/manual/download?format=html") as resp:
                assert resp.status == 200
                assert "attachment" in (resp.headers.get("Content-Disposition") or "")
                assert ".html" in (resp.headers.get("Content-Disposition") or "")
                assert "text/html" in (resp.headers.get("Content-Type") or "")
                assert len(resp.read()) > 100_000

            with urlopen(base + "/api/manual/download?format=pdf") as resp:
                assert resp.status == 200
                assert "attachment" in (resp.headers.get("Content-Disposition") or "")
                assert ".pdf" in (resp.headers.get("Content-Disposition") or "")
                assert "application/pdf" in (resp.headers.get("Content-Type") or "")
                pdf_bytes = resp.read()
                assert pdf_bytes.startswith(b"%PDF-")
                assert len(pdf_bytes) > 100_000
                # 校验 PDF 全部页面均为 ISO 216 A4 标准尺寸 (210mm x 297mm, 允许 ±1mm 浮点舍入)
                import re
                boxes = re.findall(rb"/MediaBox\s*\[\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s+([\d.\-]+)\s*\]", pdf_bytes)
                assert len(boxes) >= 10
                for x0, y0, x1, y1 in boxes:
                    w_mm = (float(x1) - float(x0)) * 25.4 / 72.0
                    h_mm = (float(y1) - float(y0)) * 25.4 / 72.0
                    assert abs(w_mm - 210.0) <= 1.0 and abs(h_mm - 297.0) <= 1.0, f"非 A4 尺寸: {w_mm:.1f}x{h_mm:.1f}mm"
        finally:
            server.shutdown()
            server.server_close()
            worker.join()
    finally:
        storage.DEFAULT_DB_PATH = orig_path
