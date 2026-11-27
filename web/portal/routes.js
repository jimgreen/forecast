/* 4 逻辑分组 · 10 一级目录 · 11 套专属大屏 路由注册表 */
(() => {
  "use strict";

  const NAV_GROUPS = [
    { id: "overview", i18n: "nav.group.overview" },
    { id: "modeling", i18n: "nav.group.modeling" },
    { id: "analytics", i18n: "nav.group.analytics" },
    { id: "admin", i18n: "nav.group.admin" },
  ];

  /* ctxMode:
   *  - "none"      : 隐藏全局 contextBar（页面自带专属控制条或无需全局筛选，最大化大屏视口）
   *  - "mode_only" : 仅保留大屏/操作台瞬切与预测点选择（用于数据源定义与统计分析）
   *  - "full"      : 完整模式切换 + 业务域 + 周期 + 预测点上下文栏
   */
  const MAIN_NAV = [
    { group: "overview", path: "/home", id: "home", icon: "home", i18n: "nav.main.cockpit", badgeI18n: "nav.badge.cockpit", hasScreen: false, ctxMode: "none" },
    { group: "overview", path: "/system", id: "system", icon: "system", i18n: "nav.main.home", badgeI18n: "nav.badge.home", hasScreen: false, ctxMode: "none" },
    {
      group: "modeling",
      path: "/data-sources/overview",
      workPath: "/data-sources/nwp",
      id: "datasources",
      icon: "datasources",
      i18n: "nav.main.datasources",
      badgeI18n: "nav.badge.datasources",
      hasScreen: true,
      ctxMode: "mode_only",
      subCenters: [
        { key: "overview", label: "三中心总大屏", screenPath: "/data-sources/overview", workPath: "/data-sources/nwp" },
        { key: "nwp", label: "多源数值天气中心", screenPath: "/data-sources/nwp/overview", workPath: "/data-sources/nwp" },
        { key: "micro", label: "本地微气象中心", screenPath: "/data-sources/micro/overview", workPath: "/data-sources/micro" },
        { key: "history", label: "历史数据中心", screenPath: "/data-sources/history/overview", workPath: "/data-sources/history" },
      ],
    },
    { group: "modeling", path: "/points/overview", workPath: "/points", id: "points", icon: "points", i18n: "nav.main.points", badgeI18n: "nav.badge.points", hasScreen: true, ctxMode: "full" },
    { group: "modeling", path: "/training/overview", workPath: "/training", id: "training", icon: "training", i18n: "nav.main.training", badgeI18n: "nav.badge.training", hasScreen: true, ctxMode: "full" },
    { group: "modeling", path: "/launch/overview", workPath: "/launch", id: "launch", icon: "launch", i18n: "nav.main.launch", badgeI18n: "nav.badge.launch", hasScreen: true, ctxMode: "full" },
    { group: "analytics", path: "/realtime-monitor/overview", workPath: "/realtime-monitor", id: "monitor", icon: "monitor", i18n: "nav.main.monitor", badgeI18n: "nav.badge.monitor", hasScreen: true, ctxMode: "full" },
    { group: "analytics", path: "/stats/overview", workPath: "/stats", id: "stats", icon: "stats", i18n: "nav.main.stats", badgeI18n: "nav.badge.stats", hasScreen: true, ctxMode: "mode_only" },
    { group: "analytics", path: "/evaluation/overview", workPath: "/evaluation", id: "evaluation", icon: "evaluation", i18n: "nav.main.evaluation", badgeI18n: "nav.badge.evaluation", hasScreen: true, ctxMode: "full" },
    { group: "admin", path: "/settings", id: "settings", icon: "settings", i18n: "nav.main.settings", badgeI18n: "nav.badge.settings", hasScreen: false, ctxMode: "none" },
    { group: "admin", path: "/logs", id: "logs", icon: "logs", i18n: "nav.main.logs", badgeI18n: "nav.badge.logs", hasScreen: false, ctxMode: "none" },
  ];

  const SCREEN_TOUR_PATHS = [
    "/home",
    "/system",
    "/data-sources/overview",
    "/data-sources/nwp/overview",
    "/data-sources/micro/overview",
    "/data-sources/history/overview",
    "/points/overview",
    "/training/overview",
    "/launch/overview",
    "/realtime-monitor/overview",
    "/stats/overview",
    "/evaluation/overview",
  ];

  const ROUTE_MAP = new Map();
  for (const item of MAIN_NAV) {
    if (item.subCenters) {
      ROUTE_MAP.set("/data-sources/overview", { ...item, mode: "screen", subCenter: "overview", subLabel: "三中心总大屏", routePath: "/data-sources/overview", path: "/data-sources/overview", workPath: "/data-sources/nwp" });
      ROUTE_MAP.set("/data-sources", { ...item, mode: "screen", subCenter: "overview", subLabel: "三中心总大屏", routePath: "/data-sources/overview", path: "/data-sources/overview", workPath: "/data-sources/nwp" });
      for (const sc of item.subCenters) {
        if (sc.key === "overview") continue;
        ROUTE_MAP.set(sc.screenPath, { ...item, mode: "screen", subCenter: sc.key, subLabel: sc.label, routePath: sc.screenPath, path: sc.screenPath, workPath: sc.workPath });
        ROUTE_MAP.set(sc.workPath, { ...item, mode: "work", subCenter: sc.key, subLabel: sc.label, routePath: sc.workPath, path: sc.screenPath, workPath: sc.workPath });
      }
    } else if (item.hasScreen) {
      ROUTE_MAP.set(item.path, { ...item, mode: "screen", routePath: item.path });
      ROUTE_MAP.set(item.workPath, { ...item, mode: "work", routePath: item.workPath });
    } else {
      ROUTE_MAP.set(item.path, { ...item, mode: "screen", routePath: item.path });
    }
  }

  const LEGACY_MAP = {
    "/": "/home",
    "/week-ahead": "/system",
    "/day-ahead": "/system",
    "/intraday": "/system",
    "/web/index.html": "/home",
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
    "/web/nwp-config.html": "/data-sources/nwp",
  };

  function resolveRoute(pathname, search = "") {
    const clean = (pathname || "/").replace(/\/+$/, "") || "/";
    // 兼容旧版实时监视 ?tab=stats / ?tab=nwp 直达独立模块
    if (clean === "/realtime-monitor" && search) {
      const tab = new URLSearchParams(search).get("tab");
      if (tab === "stats") return ROUTE_MAP.get("/stats");
      if (tab === "nwp") return ROUTE_MAP.get("/data-sources/nwp/overview");
    }
    if (ROUTE_MAP.has(clean)) return ROUTE_MAP.get(clean);
    if (LEGACY_MAP[clean]) return ROUTE_MAP.get(LEGACY_MAP[clean]);
    return ROUTE_MAP.get("/home");
  }

  window.ForecastRoutes = {
    NAV_GROUPS,
    MAIN_NAV,
    SCREEN_TOUR_PATHS,
    ROUTE_MAP,
    resolveRoute,
  };
})();
