/* 三域解耦扁平路由注册表：顶栏切域（气象/新能源/负荷），左栏固定独立模块 */
(() => {
  "use strict";

  const NAV_GROUPS = [
    { id: "core", label: "核心预测" },
    { id: "analytics", label: "监视与评价" },
    { id: "admin", label: "系统管理" },
  ];

  /* ctxMode:
   *  - "none"          : 隐藏上下文栏（仅全局系统设置与运行日志）
   *  - "domain_only"   : 左侧固定三域切换器，右侧不额外渲染全局控件
   *  - "point_only"    : 左侧三域切换器 + 右侧当前域点位选择器
   *  - "point_horizon" : 左侧三域切换器 + 右侧当前域点位与周期选择器
   */
  const MAIN_NAV = [
    { group: "core", path: "/home", id: "home", icon: "home", label: "预测总览", ctxMode: "domain_only" },
    { group: "core", path: "/data-sources", id: "datasources", icon: "datasources", label: "数据源", ctxMode: "domain_only" },
    { group: "core", path: "/points", id: "points", icon: "points", label: "预测点", ctxMode: "domain_only" },
    { group: "core", path: "/training", id: "training", icon: "training", label: "模型训练", ctxMode: "point_horizon" },
    { group: "core", path: "/launch", id: "launch", icon: "launch", label: "算法启动", ctxMode: "domain_only" },
    { group: "analytics", path: "/realtime-monitor", id: "monitor", icon: "monitor", label: "预测监视", ctxMode: "point_only" },
    { group: "analytics", path: "/stats", id: "stats", icon: "stats", label: "周期统计", ctxMode: "point_only" },
    { group: "analytics", path: "/evaluation", id: "evaluation", icon: "evaluation", label: "精度评价", ctxMode: "point_horizon" },
    { group: "admin", path: "/settings", id: "settings", icon: "settings", label: "数据仓与设置", ctxMode: "none" },
    { group: "admin", path: "/logs", id: "logs", icon: "logs", label: "运行日志", ctxMode: "none" },
  ];

  const ROUTE_MAP = new Map();
  for (const item of MAIN_NAV) {
    ROUTE_MAP.set(item.path, { ...item, routePath: item.path });
  }

  // 完整向后兼容既有全部旧路由，统一收敛到独立模块页面
  const LEGACY_MAP = {
    "/": "/home",
    "/system": "/home",
    "/week-ahead": "/home",
    "/day-ahead": "/home",
    "/intraday": "/home",
    "/data-sources/overview": "/data-sources",
    "/data-sources/nwp/overview": "/data-sources",
    "/data-sources/nwp": "/data-sources",
    "/data-sources/micro/overview": "/data-sources",
    "/data-sources/micro": "/data-sources",
    "/data-sources/history/overview": "/data-sources",
    "/data-sources/history": "/data-sources",
    "/points/overview": "/points",
    "/training/overview": "/training",
    "/launch/overview": "/launch",
    "/realtime-monitor/overview": "/realtime-monitor",
    "/stats/overview": "/stats",
    "/evaluation/overview": "/evaluation",
    "/web/index.html": "/home",
    "/web/points.html": "/points",
    "/web/point-config.html": "/points",
    "/web/model-training.html": "/training",
    "/web/model-update.html": "/training",
    "/web/manual-run.html": "/launch",
    "/web/auto-schedule.html": "/launch",
    "/web/history.html": "/logs",
    "/web/results.html": "/realtime-monitor",
    "/web/evaluation.html": "/evaluation",
    "/web/system-settings.html": "/settings",
    "/web/nwp-config.html": "/data-sources",
  };

  function resolveRoute(pathname, search = "") {
    const clean = (pathname || "/").replace(/\/+$/, "") || "/";
    if (clean === "/realtime-monitor" && search) {
      const tab = new URLSearchParams(search).get("tab");
      if (tab === "stats") return ROUTE_MAP.get("/stats");
      if (tab === "nwp") return ROUTE_MAP.get("/data-sources");
    }
    if (ROUTE_MAP.has(clean)) return ROUTE_MAP.get(clean);
    if (LEGACY_MAP[clean]) return ROUTE_MAP.get(LEGACY_MAP[clean]);
    return ROUTE_MAP.get("/home");
  }

  window.ForecastRoutes = {
    NAV_GROUPS,
    MAIN_NAV,
    SCREEN_TOUR_PATHS: MAIN_NAV.map((it) => it.path),
    ROUTE_MAP,
    resolveRoute,
  };
})();
