/* 多语言（zh-CN / en-US / ru-RU）与 SCADA 同源 14 套主题偏好引擎 */
(() => {
  "use strict";

  const THEME_KEY = "forecast_ui_theme";
  const LANG_KEY = "forecast_ui_lang";

  const THEMES = [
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
  ];

  const DARK_THEMES = new Set([
    "ocean-slate",
    "precision-dark",
    "sci-fi-cyan",
    "sci-fi-purple",
    "sci-fi-matrix",
    "nord-dark",
    "industrial-amber",
    "glassmorphism",
  ]);

  const LANGS = ["zh-CN", "en-US", "ru-RU"];

  const I18N_DICT = {
    "zh-CN": {
      "app.brand": "FORECAST",
      "app.subtitle": "南极考察站高比例新能源预测平台",
      "ui.theme.label": "界面风格",
      "ui.lang.label": "界面语言",
      "ui.prefs.btn": "风格",
      "ui.fullscreen": "全屏切换",
      "ui.refresh": "刷新",
      "ui.connected": "Web 已连接",
      "ui.disconnected": "Web 连接失败",
      "ui.checking": "连接检查中…",
      "ui.theme.ocean-slate": "深海工业蓝",
      "ui.theme.precision-dark": "精密暗黑",
      "ui.theme.sci-fi-cyan": "科幻 · 电光青",
      "ui.theme.sci-fi-purple": "科幻 · 赛博紫",
      "ui.theme.sci-fi-matrix": "科幻 · 矩阵绿",
      "ui.theme.nord-dark": "北欧极夜",
      "ui.theme.industrial-amber": "碳黑琥珀",
      "ui.theme.glassmorphism": "毛玻璃拟态",
      "ui.theme.minimalist-light": "极简明亮",
      "ui.theme.arctic-frost": "极地冰蓝",
      "ui.theme.slate-daylight": "冷灰工程",
      "ui.theme.warm-paper": "护眼暖纸",
      "ui.theme.bento-grid": "便当盒网格",
      "ui.theme.editorial": "编辑杂志",

      "nav.section.system": "主目录",
      "nav.section.modules": "多尺度调度预测",
      "nav.group.overview": "指挥总览",
      "nav.group.modeling": "数据与建模",
      "nav.group.analytics": "监视与评估",
      "nav.group.admin": "系统运维",
      "nav.system.overview": "总览大屏",
      "nav.realtime.monitor": "实时监视",
      "nav.main.cockpit": "全息首页",
      "nav.main.home": "总览大屏",
      "nav.main.datasources": "数据源定义",
      "nav.main.points": "点位定义",
      "nav.main.training": "模型训练",
      "nav.main.launch": "算法启动",
      "nav.main.monitor": "实时监视",
      "nav.main.stats": "统计分析",
      "nav.main.evaluation": "预测评价",
      "nav.main.settings": "参数配置",
      "nav.main.logs": "运行日志",
      "nav.sub.screen": "大屏主页面",
      "nav.sub.work": "业务操作台",
      "nav.badge.cockpit": "实景",
      "nav.badge.home": "总屏",
      "nav.badge.datasources": "3中心",
      "nav.badge.points": "点位",
      "nav.badge.training": "多模",
      "nav.badge.launch": "调度",
      "nav.badge.monitor": "4线",
      "nav.badge.stats": "日月年",
      "nav.badge.evaluation": "加权",
      "nav.badge.settings": "策略",
      "nav.badge.logs": "审计",
      "ui.tour": "大屏巡检轮播",
      "ctx.screen": "大屏主页",
      "ctx.work": "操作台",
      "ctx.allDomains": "全部域",
      "ctx.h.week_ahead": "周前 7d",
      "ctx.h.day_ahead": "日前 24h",
      "ctx.h.ultrashort": "日内 4h",
      "ctx.h.hour_ahead": "小时前 1h",
      "mod.week_ahead": "周前预测",
      "mod.day_ahead": "日前预测",
      "mod.intraday": "日内预测",
      "mod.week_ahead.tag": "7天 · 672点",
      "mod.day_ahead.tag": "24h · 96点",
      "mod.intraday.tag": "4h / 1h",
      "sub.overview": "大屏主页",
      "sub.weather": "气象预测",
      "sub.renewable": "新能源预测",
      "sub.load": "负荷预测",
      "page.overview": "大屏主页面",
      "page.points": "点位定义",
      "page.run": "预测启动",
      "page.query": "历史查询",
      "page.eval": "预测评价",
      "page.config": "参数配置",

      "horizon.week_ahead": "周前 · 7天 (672点)",
      "horizon.day_ahead": "日前 · 24h (96点)",
      "horizon.ultrashort": "日内超短期 · 4h (16点)",
      "horizon.hour_ahead": "日内小时前 · 1h (4点)",

      "scope.all": "全部粒度",
      "scope.grid": "全网预测",
      "scope.group": "组合预测",
      "scope.unit": "单机预测",
      "domain.weather": "气象地点",
      "domain.renewable": "新能源",
      "domain.load": "负荷",
      "domain.mixed": "综合微网",

      "kpi.points": "启用预测点",
      "kpi.pv": "光伏预测",
      "kpi.wind": "风电预测",
      "kpi.renewable": "新能源总出力",
      "kpi.load": "负荷预测",
      "kpi.netLoad": "净负荷",
      "kpi.penetration": "新能源渗透率",
      "kpi.windSpeed": "预测风速",
      "kpi.temp": "预测气温",
      "kpi.solar": "太阳辐射",
      "kpi.models": "启用模型",
      "kpi.schedules": "自动调度",
      "kpi.pendingEval": "待实测评估",
      "kpi.curtailment": "弃电状态",
      "kpi.renewableKwh": "预计新能源电量",
      "kpi.loadKwh": "预计总用电量",
      "kpi.peakLoad": "峰值负荷",
      "kpi.valleyLoad": "谷值负荷",
      "kpi.mae": "平均 MAE",
      "kpi.rmse": "平均 RMSE",
      "kpi.bias": "偏差 BIAS",
      "kpi.nmae": "归一化 nMAE",

      "action.newPoint": "新增预测点",
      "action.edit": "编辑",
      "action.delete": "删除",
      "action.train": "单独训练",
      "action.rollingUpdate": "滚动更新",
      "action.runNow": "立即启动预测",
      "action.runSelected": "启动所选点预测",
      "action.runAll": "一键全链预测",
      "action.query": "查询",
      "action.exportCsv": "导出 CSV",
      "action.exportDispatch": "导出调度输入",
      "action.exportStats": "导出统计",
      "action.backLatest": "返回最新",
      "action.viewResult": "查看结果",
      "action.retry": "重试",
      "action.evaluate": "立即评价",
      "action.evaluatePending": "刷新待实测评价",
      "action.save": "保存配置",
      "action.addSchedule": "保存定时任务",
      "action.selectAll": "全选",
      "action.clearAll": "清空",
      "action.cancel": "取消",
      "action.confirm": "确认",
      "action.confirmDelete": "确认删除",
      "action.drill": "进入大屏 →",

      "status.success": "成功",
      "status.failed": "失败",
      "status.running": "运行中",
      "status.accepted": "已排队",
      "status.pending": "待实测",
      "status.enabled": "启用",
      "status.disabled": "停用",
      "status.unknown": "未知",
      "status.confirmed": "已确认",

      "alert.POLAR_HIGH_WIND": "极地大风预警",
      "alert.POLAR_LOW_TEMP": "极地低温预警",
      "alert.HIGH_RENEWABLE_SHARE": "高渗透率运行",
      "alert.SURPLUS_CURTAIL_RISK": "弃电/盈余风险",

      "modal.confirmDeleteTitle": "确认删除",
      "modal.confirmDeletePoint": "删除预测点 {id} ({name}) 及其关联预测与评价记录？",
      "modal.confirmDeleteSchedule": "删除定时任务 {name} ？",
      "empty.none": "—",
      "empty.noData": "暂无数据",
      "ui.manual": "说明书",
      "ui.manual.online": "在线阅读说明书",
      "ui.manual.html": "下载 HTML 离线版",
      "ui.manual.pdf": "下载 PDF 印刷版",
      "strategy.gbdt_tree": "梯度提升树 (GBDT)",
      "season.polar_day": "极昼",
      "season.polar_night": "极夜",
      "season.transition": "过渡季",
      "metric.coverage": "覆盖率",
      "metric.storageReserve": "储能备用(峰)",
      "rolling.auto": "自动滚动",
      "rolling.runOne": "↻ 一键滚动更新",
      "rolling.runAll": "↻ 立即全站滚动",
      "rolling.policy": "滚动策略",
      "rolling.audit": "滚动审计 →",
      "rolling.guardKept": "防退化保旧",
      "rolling.guardActivated": "已切新版",
      "action.dispatchCsv": "调度 CSV",
      "ai.btn": "AI 助手",
      "ai.title": "AI 调度助手",
      "ai.mode.deepseek": "DeepSeek 在线",
      "ai.mode.offline": "离线 Harness",
      "ai.config": "配置",
      "ai.reset": "清空",
      "ai.expand": "宽屏切换",
      "ai.close": "关闭",
      "ai.placeholder": "输入问题或指令（Enter 发送，Shift+Enter 换行）",
      "ai.send": "发送",
      "ai.thinking": "执行工具与推理中…",
      "ai.quick.dispatch": "调度与储能备用",
      "ai.quick.eval": "五模型精度诊断",
      "ai.quick.nwp": "NWP 赛马分析",
      "ai.quick.run": "触发日前预测",
      "ai.cfg.model": "DeepSeek 模型",
      "ai.cfg.baseUrl": "API Base URL",
      "ai.cfg.apiKey": "API Key",
      "ai.cfg.apiKeyPh": "sk-...（留空保持已存密钥）",
      "ai.cfg.maxSteps": "最大工具步数",
      "ai.cfg.approval": "写库与高危操作需人工确认",
      "ai.cfg.test": "测试连通",
      "ai.cfg.save": "保存配置",
      "ai.cfg.clearKey": "清除密钥",
      "ai.approve.high": "高危写库确认",
      "ai.approve.write": "写库操作确认",
      "ai.approve.confirm": "确认执行",
      "ai.approve.reject": "取消",
      "ai.approve.done": "已执行",
      "ai.approve.rejected": "已取消",
      "ai.trace.label": "工具轨迹",
      "ai.reasoning.label": "推理过程",
    },

    "en-US": {
      "app.brand": "FORECAST",
      "app.subtitle": "Antarctic Station High-Renewable Forecast Platform",
      "ui.theme.label": "Theme",
      "ui.lang.label": "Language",
      "ui.prefs.btn": "UI",
      "ui.fullscreen": "Fullscreen",
      "ui.refresh": "Refresh",
      "ui.connected": "Connected",
      "ui.disconnected": "Disconnected",
      "ui.checking": "Checking…",
      "ui.theme.ocean-slate": "Ocean Slate",
      "ui.theme.precision-dark": "Precision Dark",
      "ui.theme.sci-fi-cyan": "Sci-Fi · Cyan",
      "ui.theme.sci-fi-purple": "Sci-Fi · Purple",
      "ui.theme.sci-fi-matrix": "Sci-Fi · Matrix",
      "ui.theme.nord-dark": "Nord Dark",
      "ui.theme.industrial-amber": "Industrial Amber",
      "ui.theme.glassmorphism": "Glassmorphism",
      "ui.theme.minimalist-light": "Minimalist Light",
      "ui.theme.arctic-frost": "Arctic Frost",
      "ui.theme.slate-daylight": "Slate Daylight",
      "ui.theme.warm-paper": "Warm Paper",
      "ui.theme.bento-grid": "Bento Grid",
      "ui.theme.editorial": "Editorial",

      "nav.section.system": "Main Menu",
      "nav.section.modules": "Dispatch Horizons",
      "nav.group.overview": "Command Hub",
      "nav.group.modeling": "Data & Modeling",
      "nav.group.analytics": "Monitor & Stats",
      "nav.group.admin": "Operations",
      "nav.system.overview": "Overview",
      "nav.realtime.monitor": "Live Monitor",
      "nav.main.cockpit": "Holo Home",
      "nav.main.home": "Overview",
      "nav.main.datasources": "Data Sources",
      "nav.main.points": "Forecast Points",
      "nav.main.training": "Model Training",
      "nav.main.launch": "Algorithm Launch",
      "nav.main.monitor": "Live Monitor",
      "nav.main.stats": "Period Stats",
      "nav.main.evaluation": "Evaluation",
      "nav.main.settings": "Parameters",
      "nav.main.logs": "Run Logs",
      "nav.sub.screen": "Overview Screen",
      "nav.sub.work": "Console",
      "nav.badge.cockpit": "HOME",
      "nav.badge.home": "HUB",
      "nav.badge.datasources": "SRC",
      "nav.badge.points": "PTS",
      "nav.badge.training": "ML",
      "nav.badge.launch": "RUN",
      "nav.badge.monitor": "4-LN",
      "nav.badge.stats": "STAT",
      "nav.badge.evaluation": "ENS",
      "nav.badge.settings": "CFG",
      "nav.badge.logs": "LOG",
      "ui.tour": "Auto Screen Tour",
      "ctx.screen": "Screen",
      "ctx.work": "Console",
      "ctx.allDomains": "All",
      "ctx.h.week_ahead": "Week 7d",
      "ctx.h.day_ahead": "Day 24h",
      "ctx.h.ultrashort": "Intra 4h",
      "ctx.h.hour_ahead": "Hour 1h",
      "mod.week_ahead": "Week-Ahead",
      "mod.day_ahead": "Day-Ahead",
      "mod.intraday": "Intraday",
      "mod.week_ahead.tag": "7d · 672 pts",
      "mod.day_ahead.tag": "24h · 96 pts",
      "mod.intraday.tag": "4h / 1h",
      "sub.overview": "Overview Screen",
      "sub.weather": "Weather",
      "sub.renewable": "Renewable",
      "sub.load": "Load",
      "page.overview": "Dashboard",
      "page.points": "Points",
      "page.run": "Launch",
      "page.query": "History",
      "page.eval": "Evaluation",
      "page.config": "Config",

      "horizon.week_ahead": "Week-Ahead · 7d (672)",
      "horizon.day_ahead": "Day-Ahead · 24h (96)",
      "horizon.ultrashort": "Intraday 4h (16)",
      "horizon.hour_ahead": "Intraday 1h (4)",

      "scope.all": "All Scopes",
      "scope.grid": "Grid",
      "scope.group": "Group",
      "scope.unit": "Unit",
      "domain.weather": "Weather Site",
      "domain.renewable": "Renewable",
      "domain.load": "Load",
      "domain.mixed": "Microgrid",

      "kpi.points": "Active Points",
      "kpi.pv": "PV Forecast",
      "kpi.wind": "Wind Forecast",
      "kpi.renewable": "Renewable Total",
      "kpi.load": "Load Forecast",
      "kpi.netLoad": "Net Load",
      "kpi.penetration": "RES Share",
      "kpi.windSpeed": "Wind Speed",
      "kpi.temp": "Temperature",
      "kpi.solar": "Irradiance",
      "kpi.models": "Models",
      "kpi.schedules": "Schedules",
      "kpi.pendingEval": "Pending Eval",
      "kpi.curtailment": "Curtailment",
      "kpi.renewableKwh": "RES Energy",
      "kpi.loadKwh": "Load Energy",
      "kpi.peakLoad": "Peak Load",
      "kpi.valleyLoad": "Valley Load",
      "kpi.mae": "Avg MAE",
      "kpi.rmse": "Avg RMSE",
      "kpi.bias": "BIAS",
      "kpi.nmae": "nMAE",

      "action.newPoint": "Add Point",
      "action.edit": "Edit",
      "action.delete": "Delete",
      "action.train": "Train",
      "action.rollingUpdate": "Rolling Update",
      "action.runNow": "Run Now",
      "action.runSelected": "Run Selected",
      "action.runAll": "Run All",
      "action.query": "Query",
      "action.exportCsv": "Export CSV",
      "action.exportDispatch": "Export Dispatch Input",
      "action.exportStats": "Export Stats",
      "action.backLatest": "Latest",
      "action.viewResult": "Inspect",
      "action.retry": "Retry",
      "action.evaluate": "Evaluate",
      "action.evaluatePending": "Refresh Pending",
      "action.save": "Save",
      "action.addSchedule": "Save Schedule",
      "action.selectAll": "All",
      "action.clearAll": "Clear",
      "action.cancel": "Cancel",
      "action.confirm": "Confirm",
      "action.confirmDelete": "Delete",
      "action.drill": "Open →",

      "status.success": "Success",
      "status.failed": "Failed",
      "status.running": "Running",
      "status.accepted": "Queued",
      "status.pending": "Pending",
      "status.enabled": "Enabled",
      "status.disabled": "Disabled",
      "status.unknown": "Unknown",
      "status.confirmed": "Confirmed",

      "alert.POLAR_HIGH_WIND": "High Wind",
      "alert.POLAR_LOW_TEMP": "Extreme Cold",
      "alert.HIGH_RENEWABLE_SHARE": "High RES Share",
      "alert.SURPLUS_CURTAIL_RISK": "Surplus Risk",

      "modal.confirmDeleteTitle": "Confirm Delete",
      "modal.confirmDeletePoint": "Delete point {id} ({name}) and related forecast records?",
      "modal.confirmDeleteSchedule": "Delete schedule {name}?",
      "empty.none": "—",
      "empty.noData": "No Data",
      "ui.manual": "Manual",
      "ui.manual.online": "Read Manual Online",
      "ui.manual.html": "Download HTML",
      "ui.manual.pdf": "Download PDF",
      "strategy.gbdt_tree": "Gradient Boosted Trees (GBDT)",
      "season.polar_day": "Polar Day",
      "season.polar_night": "Polar Night",
      "season.transition": "Transition",
      "metric.coverage": "PICP-80",
      "metric.storageReserve": "Reserve (Peak)",
      "rolling.auto": "Auto Roll",
      "rolling.runOne": "↻ Roll Update",
      "rolling.runAll": "↻ Roll All Now",
      "rolling.policy": "Roll Policy",
      "rolling.audit": "Roll Audit →",
      "rolling.guardKept": "Guard Kept Old",
      "rolling.guardActivated": "Activated",
      "action.dispatchCsv": "Dispatch CSV",
      "ai.btn": "AI Copilot",
      "ai.title": "AI Dispatch Copilot",
      "ai.mode.deepseek": "DeepSeek Live",
      "ai.mode.offline": "Offline Harness",
      "ai.config": "Config",
      "ai.reset": "Clear",
      "ai.expand": "Wide Mode",
      "ai.close": "Close",
      "ai.placeholder": "Ask or issue command (Enter to send, Shift+Enter newline)",
      "ai.send": "Send",
      "ai.thinking": "Running tools & reasoning…",
      "ai.quick.dispatch": "Dispatch & Reserve",
      "ai.quick.eval": "5-Model Diagnosis",
      "ai.quick.nwp": "NWP Ranking",
      "ai.quick.run": "Run Day-Ahead",
      "ai.cfg.model": "DeepSeek Model",
      "ai.cfg.baseUrl": "API Base URL",
      "ai.cfg.apiKey": "API Key",
      "ai.cfg.apiKeyPh": "sk-... (leave blank to keep)",
      "ai.cfg.maxSteps": "Max Tool Steps",
      "ai.cfg.approval": "Require approval for write/high-risk tools",
      "ai.cfg.test": "Test Link",
      "ai.cfg.save": "Save",
      "ai.cfg.clearKey": "Clear Key",
      "ai.approve.high": "High-Risk Write Approval",
      "ai.approve.write": "Write Action Approval",
      "ai.approve.confirm": "Approve & Run",
      "ai.approve.reject": "Cancel",
      "ai.approve.done": "Executed",
      "ai.approve.rejected": "Cancelled",
      "ai.trace.label": "Tool Trace",
      "ai.reasoning.label": "Reasoning",
    },

    "ru-RU": {
      "app.brand": "FORECAST",
      "app.subtitle": "Прогнозирование ВИЭ антарктической станции",
      "ui.theme.label": "Стиль",
      "ui.lang.label": "Язык",
      "ui.prefs.btn": "Вид",
      "ui.fullscreen": "Полный экран",
      "ui.refresh": "Обновить",
      "ui.connected": "Связь ОК",
      "ui.disconnected": "Нет связи",
      "ui.checking": "Проверка…",
      "ui.theme.ocean-slate": "Глубокий океан",
      "ui.theme.precision-dark": "Тёмный приборный",
      "ui.theme.sci-fi-cyan": "Sci-Fi · Циан",
      "ui.theme.sci-fi-purple": "Sci-Fi · Пурпур",
      "ui.theme.sci-fi-matrix": "Sci-Fi · Матрица",
      "ui.theme.nord-dark": "Полярная ночь",
      "ui.theme.industrial-amber": "Янтарь и карбон",
      "ui.theme.glassmorphism": "Стекломорфизм",
      "ui.theme.minimalist-light": "Светлый минимализм",
      "ui.theme.arctic-frost": "Арктический лёд",
      "ui.theme.slate-daylight": "Инженерный серый",
      "ui.theme.warm-paper": "Тёплая бумага",
      "ui.theme.bento-grid": "Сетка Бенто",
      "ui.theme.editorial": "Журнальный",

      "nav.section.system": "Главное меню",
      "nav.section.modules": "Горизонты диспетчеризации",
      "nav.group.overview": "Обзор",
      "nav.group.modeling": "Данные и модели",
      "nav.group.analytics": "Мониторинг и статистика",
      "nav.group.admin": "Эксплуатация",
      "nav.system.overview": "Главный экран",
      "nav.realtime.monitor": "Онлайн-монитор",
      "nav.main.cockpit": "Главная",
      "nav.main.home": "Главный экран",
      "nav.main.datasources": "Источники данных",
      "nav.main.points": "Точки прогноза",
      "nav.main.training": "Обучение моделей",
      "nav.main.launch": "Запуск алгоритмов",
      "nav.main.monitor": "Онлайн-монитор",
      "nav.main.stats": "Статистика",
      "nav.main.evaluation": "Оценка точности",
      "nav.main.settings": "Параметры",
      "nav.main.logs": "Журнал работы",
      "nav.sub.screen": "Сводный экран",
      "nav.sub.work": "Пульт",
      "nav.badge.cockpit": "ДОМ",
      "nav.badge.home": "ЭКР",
      "nav.badge.datasources": "ИСТ",
      "nav.badge.points": "ТЧК",
      "nav.badge.training": "ОБУЧ",
      "nav.badge.launch": "ПУСК",
      "nav.badge.monitor": "4-Л",
      "nav.badge.stats": "СТАТ",
      "nav.badge.evaluation": "АНС",
      "nav.badge.settings": "КОНФ",
      "nav.badge.logs": "ЛОГ",
      "ui.tour": "Автообход экранов",
      "ctx.screen": "Экран",
      "ctx.work": "Пульт",
      "ctx.allDomains": "Все",
      "ctx.h.week_ahead": "Нед. 7д",
      "ctx.h.day_ahead": "Сут. 24ч",
      "ctx.h.ultrashort": "4ч",
      "ctx.h.hour_ahead": "1ч",
      "mod.week_ahead": "Недельный",
      "mod.day_ahead": "Суточный",
      "mod.intraday": "Внутрисуточный",
      "mod.week_ahead.tag": "7д · 672 т.",
      "mod.day_ahead.tag": "24ч · 96 т.",
      "mod.intraday.tag": "4ч / 1ч",
      "sub.overview": "Сводный экран",
      "sub.weather": "Метеопрогноз",
      "sub.renewable": "Прогноз ВИЭ",
      "sub.load": "Прогноз нагрузки",
      "page.overview": "Экран",
      "page.points": "Точки",
      "page.run": "Запуск",
      "page.query": "История",
      "page.eval": "Оценка",
      "page.config": "Параметры",

      "horizon.week_ahead": "Недельный · 7д (672)",
      "horizon.day_ahead": "Суточный · 24ч (96)",
      "horizon.ultrashort": "Сверхкраткий · 4ч (16)",
      "horizon.hour_ahead": "Часовой · 1ч (4)",

      "scope.all": "Все уровни",
      "scope.grid": "Вся сеть",
      "scope.group": "Группа",
      "scope.unit": "Агрегат",
      "domain.weather": "Метеоточка",
      "domain.renewable": "ВИЭ",
      "domain.load": "Нагрузка",
      "domain.mixed": "Микросеть",

      "kpi.points": "Точки",
      "kpi.pv": "СЭС",
      "kpi.wind": "ВЭС",
      "kpi.renewable": "Всего ВИЭ",
      "kpi.load": "Нагрузка",
      "kpi.netLoad": "Чистая нагр.",
      "kpi.penetration": "Доля ВИЭ",
      "kpi.windSpeed": "Ветер",
      "kpi.temp": "Темп.",
      "kpi.solar": "Радиация",
      "kpi.models": "Модели",
      "kpi.schedules": "Расписание",
      "kpi.pendingEval": "Ожид. оценки",
      "kpi.curtailment": "Ограничение",
      "kpi.renewableKwh": "Энергия ВИЭ",
      "kpi.loadKwh": "Потребление",
      "kpi.peakLoad": "Пик нагр.",
      "kpi.valleyLoad": "Минимум",
      "kpi.mae": "Ср. MAE",
      "kpi.rmse": "Ср. RMSE",
      "kpi.bias": "Смещение",
      "kpi.nmae": "nMAE",

      "action.newPoint": "Добавить точку",
      "action.edit": "Изм.",
      "action.delete": "Удалить",
      "action.train": "Обучить",
      "action.rollingUpdate": "Дообучить",
      "action.runNow": "Запустить",
      "action.runSelected": "Запуск выбранных",
      "action.runAll": "Полный цикл",
      "action.query": "Запрос",
      "action.exportCsv": "Экспорт CSV",
      "action.exportDispatch": "Вход диспетч.",
      "action.exportStats": "Статистика",
      "action.backLatest": "Последний",
      "action.viewResult": "Открыть",
      "action.retry": "Повтор",
      "action.evaluate": "Оценить",
      "action.evaluatePending": "Обновить оценки",
      "action.save": "Сохранить",
      "action.addSchedule": "Сохранить график",
      "action.selectAll": "Все",
      "action.clearAll": "Сброс",
      "action.cancel": "Отмена",
      "action.confirm": "Подтвердить",
      "action.confirmDelete": "Удалить",
      "action.drill": "Открыть →",

      "status.success": "Успешно",
      "status.failed": "Ошибка",
      "status.running": "Выполн.",
      "status.accepted": "В очереди",
      "status.pending": "Ожидание",
      "status.enabled": "Вкл.",
      "status.disabled": "Откл.",
      "status.unknown": "Неизвестно",
      "status.confirmed": "Подтверждено",

      "alert.POLAR_HIGH_WIND": "Сильный ветер",
      "alert.POLAR_LOW_TEMP": "Сильный мороз",
      "alert.HIGH_RENEWABLE_SHARE": "Высокая доля ВИЭ",
      "alert.SURPLUS_CURTAIL_RISK": "Риск избытка",

      "modal.confirmDeleteTitle": "Подтверждение удаления",
      "modal.confirmDeletePoint": "Удалить точку {id} ({name}) и связанные прогнозы?",
      "modal.confirmDeleteSchedule": "Удалить расписание {name}?",
      "empty.none": "—",
      "empty.noData": "Нет данных",
      "ui.manual": "Справка",
      "ui.manual.online": "Открыть руководство",
      "ui.manual.html": "Скачать HTML",
      "ui.manual.pdf": "Скачать PDF",
      "strategy.gbdt_tree": "Градиентный бустинг (GBDT)",
      "season.polar_day": "Полярный день",
      "season.polar_night": "Полярная ночь",
      "season.transition": "Переходный",
      "metric.coverage": "Покрытие 80%",
      "metric.storageReserve": "Резерв (пик)",
      "rolling.auto": "Автообновл.",
      "rolling.runOne": "↻ Обновить",
      "rolling.runAll": "↻ Обновить все",
      "rolling.policy": "Политика",
      "rolling.audit": "Аудит →",
      "rolling.guardKept": "Сохранена старая",
      "rolling.guardActivated": "Активирована",
      "action.dispatchCsv": "Диспетч. CSV",
      "ai.btn": "ИИ-ассистент",
      "ai.title": "ИИ-ассистент диспетчера",
      "ai.mode.deepseek": "DeepSeek онлайн",
      "ai.mode.offline": "Локальный Harness",
      "ai.config": "Настройки",
      "ai.reset": "Очистить",
      "ai.expand": "Широкий режим",
      "ai.close": "Закрыть",
      "ai.placeholder": "Вопрос или команда (Enter — отправить)",
      "ai.send": "Отправить",
      "ai.thinking": "Выполнение инструментов…",
      "ai.quick.dispatch": "Сводка и резерв",
      "ai.quick.eval": "Диагностика 5 моделей",
      "ai.quick.nwp": "Рейтинг NWP",
      "ai.quick.run": "Запуск суточного",
      "ai.cfg.model": "Модель DeepSeek",
      "ai.cfg.baseUrl": "API Base URL",
      "ai.cfg.apiKey": "API-ключ",
      "ai.cfg.apiKeyPh": "sk-... (пусто — оставить)",
      "ai.cfg.maxSteps": "Макс. шагов",
      "ai.cfg.approval": "Подтверждение для записи и риска",
      "ai.cfg.test": "Проверка",
      "ai.cfg.save": "Сохранить",
      "ai.cfg.clearKey": "Сбросить ключ",
      "ai.approve.high": "Подтверждение опасной записи",
      "ai.approve.write": "Подтверждение записи",
      "ai.approve.confirm": "Подтвердить",
      "ai.approve.reject": "Отмена",
      "ai.approve.done": "Выполнено",
      "ai.approve.rejected": "Отменено",
      "ai.trace.label": "Трасса инструментов",
      "ai.reasoning.label": "Ход рассуждений",
    },
  };

  const THEME_SWATCHES = {
    "sci-fi-cyan": ["#040812", "#00E5FF"],
    "ocean-slate": ["#071422", "#38BDF8"],
    "precision-dark": ["#0B0F19", "#38BDF8"],
    "nord-dark": ["#242933", "#88C0D0"],
    "industrial-amber": ["#121110", "#F59E0B"],
    "glassmorphism": ["#0F172A", "#60A5FA"],
    "sci-fi-purple": ["#090614", "#C084FC"],
    "sci-fi-matrix": ["#040D08", "#00E676"],
    "arctic-frost": ["#F0F6FB", "#0284C7"],
    "minimalist-light": ["#F4F6F8", "#2563EB"],
    "slate-daylight": ["#EDF1F5", "#1D4ED8"],
    "warm-paper": ["#F6F2E9", "#15803D"],
    "bento-grid": ["#F5F5F7", "#0071E3"],
    "editorial": ["#FAF9F6", "#9F1239"],
  };

  let currentLang = "zh-CN";
  let currentTheme = "sci-fi-cyan";

  try {
    const savedLang = localStorage.getItem(LANG_KEY);
    if (savedLang && LANGS.includes(savedLang)) currentLang = savedLang;
    const savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme && THEMES.includes(savedTheme)) currentTheme = savedTheme;
  } catch (_) {}

  function t(key, params) {
    const dict = I18N_DICT[currentLang] || I18N_DICT["zh-CN"];
    let text = dict[key] ?? I18N_DICT["zh-CN"][key] ?? key;
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v ?? ""));
      }
    }
    return text;
  }

  function renderThemeSwatchGrid() {
    const grid = document.getElementById("uiThemeSwatchGrid");
    if (!grid) return;
    const darkIds = THEMES.filter((id) => DARK_THEMES.has(id));
    const lightIds = THEMES.filter((id) => !DARK_THEMES.has(id));
    const chip = (id) => {
      const [bg, acc] = THEME_SWATCHES[id] || ["#0B0F19", "#38BDF8"];
      return `<button type="button" class="ui-theme-chip ${currentTheme === id ? "active" : ""}" data-pick-theme="${id}">
        <span class="swatch-pair"><i style="background:${bg}"></i><i style="background:${acc}"></i></span>
        <span>${t(`ui.theme.${id}`)}</span>
      </button>`;
    };
    const darkLbl = currentLang === "en-US" ? "Dark / Sci-Fi (8)" : currentLang === "ru-RU" ? "Тёмные (8)" : "暗色 / 科幻 (8)";
    const lightLbl = currentLang === "en-US" ? "Light / Engineering (6)" : currentLang === "ru-RU" ? "Светлые (6)" : "浅色 / 工程 (6)";
    grid.innerHTML =
      `<div class="ui-swatch-sec">${darkLbl}</div><div class="ui-swatch-cols">${darkIds.map(chip).join("")}</div>` +
      `<div class="ui-swatch-sec">${lightLbl}</div><div class="ui-swatch-cols">${lightIds.map(chip).join("")}</div>`;
    grid.querySelectorAll("[data-pick-theme]").forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.pickTheme));
    });
  }

  function applyTheme(theme) {
    if (!THEMES.includes(theme)) theme = "sci-fi-cyan";
    currentTheme = theme;
    const root = document.documentElement;
    root.setAttribute("data-theme", theme);
    root.setAttribute("data-color-scheme", DARK_THEMES.has(theme) ? "dark" : "light");
    try { localStorage.setItem(THEME_KEY, theme); } catch (_) {}
    const sel = document.getElementById("uiThemeSelect");
    if (sel && sel.value !== theme) sel.value = theme;
    renderThemeSwatchGrid();
    window.dispatchEvent(new CustomEvent("forecast:themechange", { detail: { theme } }));
  }

  function applyLang(lang) {
    if (!LANGS.includes(lang)) lang = "zh-CN";
    currentLang = lang;
    document.documentElement.lang = lang;
    try { localStorage.setItem(LANG_KEY, lang); } catch (_) {}
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.dataset.i18n);
    });
    document.querySelectorAll("[data-i18n-title]").forEach((el) => {
      el.title = t(el.dataset.i18nTitle);
    });
    const themeSelect = document.getElementById("uiThemeSelect");
    if (themeSelect) {
      for (const opt of themeSelect.options) {
        opt.textContent = t(`ui.theme.${opt.value}`);
      }
    }
    document.querySelectorAll(".ui-prefs-lang-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.lang === lang);
    });
    const prefsBtn = document.getElementById("uiPrefsLabel");
    if (prefsBtn) {
      prefsBtn.textContent = lang === "zh-CN" ? "中" : lang === "en-US" ? "EN" : "RU";
    }
    renderThemeSwatchGrid();
    window.dispatchEvent(new CustomEvent("forecast:langchange", { detail: { lang } }));
  }

  function mountControls() {
    applyTheme(currentTheme);
    const toggle = document.getElementById("uiPrefsToggle");
    const popover = document.getElementById("uiPrefsPopover");
    const themeSelect = document.getElementById("uiThemeSelect");
    const fsBtn = document.getElementById("uiFullscreenToggle");

    if (themeSelect) {
      themeSelect.innerHTML = THEMES.map((id) => `<option value="${id}">${t(`ui.theme.${id}`)}</option>`).join("");
      themeSelect.value = currentTheme;
      themeSelect.addEventListener("change", () => applyTheme(themeSelect.value));
    }

    document.querySelectorAll(".ui-prefs-lang-btn").forEach((btn) => {
      btn.addEventListener("click", () => applyLang(btn.dataset.lang));
    });

    if (toggle && popover) {
      toggle.addEventListener("click", (e) => {
        e.stopPropagation();
        const open = popover.hidden;
        popover.hidden = !open;
        toggle.setAttribute("aria-expanded", String(open));
        if (open) {
          const rect = toggle.getBoundingClientRect();
          popover.style.top = `${rect.bottom + 6}px`;
          popover.style.right = `${Math.max(8, window.innerWidth - rect.right)}px`;
        }
      });
      document.addEventListener("click", (e) => {
        if (!popover.hidden && !popover.contains(e.target) && !toggle.contains(e.target)) {
          popover.hidden = true;
          toggle.setAttribute("aria-expanded", "false");
        }
      });
    }

    if (fsBtn) {
      fsBtn.addEventListener("click", () => {
        if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
        else document.exitFullscreen?.().catch(() => {});
      });
    }

    applyLang(currentLang);
  }

  window.ForecastI18n = {
    t,
    getLang: () => currentLang,
    getTheme: () => currentTheme,
    setLang: applyLang,
    setTheme: applyTheme,
    THEMES,
    LANGS,
    I18N_DICT,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountControls);
  } else {
    mountControls();
  }
})();
