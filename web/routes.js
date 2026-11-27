/* 8 大主目录 + 5 大核心业务模块专属大屏主页面路由注册表 */
(() => {
  "use strict";

  const MAIN_NAV = [
    { path: "/system", id: "system", icon: "system", i18n: "nav.main.home", badgeI18n: "nav.badge.home", hasScreen: false },
    { path: "/points/overview", workPath: "/points", id: "points", icon: "points", i18n: "nav.main.points", badgeI18n: "nav.badge.points", hasScreen: true },
    { path: "/training/overview", workPath: "/training", id: "training", icon: "training", i18n: "nav.main.training", badgeI18n: "nav.badge.training", hasScreen: true },
    { path: "/launch/overview", workPath: "/launch", id: "launch", icon: "launch", i18n: "nav.main.launch", badgeI18n: "nav.badge.launch", hasScreen: true },
    { path: "/realtime-monitor/overview", workPath: "/realtime-monitor", id: "monitor", icon: "monitor", i18n: "nav.main.monitor", badgeI18n: "nav.badge.monitor", hasScreen: true },
    { path: "/evaluation/overview", workPath: "/evaluation", id: "evaluation", icon: "evaluation", i18n: "nav.main.evaluation", badgeI18n: "nav.badge.evaluation", hasScreen: true },
    { path: "/settings", id: "settings", icon: "settings", i18n: "nav.main.settings", badgeI18n: "nav.badge.settings", hasScreen: false },
    { path: "/logs", id: "logs", icon: "logs", i18n: "nav.main.logs", badgeI18n: "nav.badge.logs", hasScreen: false },
  ];

  const SCREEN_TOUR_PATHS = [
    "/system",
    "/points/overview",
    "/training/overview",
    "/launch/overview",
    "/realtime-monitor/overview",
    "/evaluation/overview",
  ];

  const ROUTE_MAP = new Map();
  for (const item of MAIN_NAV) {
    if (item.hasScreen) {
      ROUTE_MAP.set(item.path, { ...item, mode: "screen", routePath: item.path });
      ROUTE_MAP.set(item.workPath, { ...item, mode: "work", routePath: item.workPath });
    } else {
      ROUTE_MAP.set(item.path, { ...item, mode: "screen", routePath: item.path });
    }
  }

  const LEGACY_MAP = {
    "/": "/system",
    "/week-ahead": "/system",
    "/day-ahead": "/system",
    "/intraday": "/system",
    "/web/index.html": "/system",
    "/web/points.html": "/points/overview",
    "/web/point-config.html": "/points",
    "/web/model-training.html": "/training/overview",
    "/web/model-update.html": "/training",
    "/web/manual-run.html": "/launch/overview",
    "/web/auto-schedule.html": "/launch",
    "/web/history.html": "/logs",
    "/web/results.html": "/realtime-monitor",
    "/web/evaluation.html": "/evaluation/overview",
    "/web/system-settings.html": "/settings",
    "/web/nwp-config.html": "/settings",
  };

  function resolveRoute(pathname) {
    const clean = (pathname || "/").replace(/\/+$/, "") || "/";
    if (ROUTE_MAP.has(clean)) return ROUTE_MAP.get(clean);
    if (LEGACY_MAP[clean]) return ROUTE_MAP.get(LEGACY_MAP[clean]);
    return ROUTE_MAP.get("/system");
  }

  window.ForecastRoutes = {
    MAIN_NAV,
    SCREEN_TOUR_PATHS,
    ROUTE_MAP,
    resolveRoute,
  };
})();
