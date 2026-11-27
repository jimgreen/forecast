# 15 分钟天气与能源预测整合工程

本目录把不同来源的开源项目作为可替换组件，在本地统一成一条 15 分钟预测链路：

```
公开 NWP（Open-Meteo / hefty） ─┐
本地气象采集（CSV/接口）       ├─ 天气融合 ─┐
历史与实时新能源出力、负荷     ─┘           ├─ 统一特征 ── 预测
                                             ├─ 光伏出力
                                             ├─ 风电出力
                                             └─ 负荷
```

预测尺度统一为：小时前 1 小时（4 点）、超短期 4 小时（16 点）、日前 24 小时（96 点）、周前 7 天（672 点），间隔均为 15 分钟。当前本地实现提供可审计的 Ridge 基线；后续可把模型替换为 `vendor/` 中的 OpenSTEF、Quartz、hefty 或 `loadforecasting` 模型，数据契约不变。

## 已下载的开源上游

| 目录 | 用途 | 许可证/说明 |
|---|---|---|
| `vendor/hefty` | NOAA GFS/GEFS/HRRR、ECMWF IFS 的风电和光伏 NWP 预测 | BSD-3-Clause |
| `vendor/openstef` | 短期能源预测、特征工程和概率预测流水线 | MPL-2.0 |
| `vendor/quartz-solar-forecast` | 站点级光伏 0–48 小时预测 | 以仓库 LICENSE 为准 |
| `vendor/loadforecasting` | Transformer、LSTM、XGBoost 等短期负荷模型 | MIT |
| `vendor/loaf` | 网格天气预报与本地传感器融合的超本地天气预测 | MIT，项目仍在开发 |

## 数据接口

本地观测 CSV 至少包含：`timestamp, wind_speed_mps, temperature_c, solar_radiation_wm2, pv_power_kw, wind_power_kw, load_kw`。也接受常见别名，如 `wind_speed_10m`、`temperature_2m`、`ghi`、`load`。新能源采集可进一步提供 `pv_available_power_kw`、`wind_available_power_kw`、`pv_curtailment_kw`、`wind_curtailment_kw`、`curtailment_flag` 和 `curtailment_reason`。可发功率与实测出力的差值只保留为原始遥测，不能单独证明发生弃电；只有来源明确提供 `curtailment_flag=1`、非空 `curtailment_reason` 或写入已确认弃电事件时，才会进入弃电统计、训练修正和后评估。确认后若缺少损失值，系统才根据可发功率与实测出力补算 15 分钟弃电功率。时间戳可带时区；无时区时按 `Pacific/Auckland` 解释并在内部转换为 UTC。

公开天气默认通过 Open-Meteo 的 forecast/archive API 获取，预测数据可按 15 分钟返回；历史数据按小时获取后重采样到 15 分钟。预测时，`fuse_weather()` 使用训练数据中最近 96 个 15 分钟点的本地观测误差做 NWP 偏差修正，并在已观测时段优先使用本地值，因此历史采集值和最新实时值会进入天气预测链路。

## 离线运行示例

```powershell
cd D:\codex\forecast
python -m pip install -e .
python scripts\demo.py
```

示例会生成 `demo_week_ahead_forecast.csv`，并验证 672 个 15 分钟周前预测点。接入真实数据时：

```python
import pandas as pd
from forecast_pipeline import IntegratedForecastPipeline, OpenMeteoProvider

observations = pd.read_csv("data/observations.csv")
pipeline = IntegratedForecastPipeline(
    provider=OpenMeteoProvider(latitude=-36.85, longitude=174.76)
).fit(observations)

hour_ahead = pipeline.predict("hour_ahead")
ultrashort = pipeline.predict("ultrashort")
day_ahead = pipeline.predict("day_ahead")
week_ahead = pipeline.predict("week_ahead")
```

真实部署前应按站点做滚动回测，分别报告天气 MAE/RMSE、光伏/风电/负荷 MAE、RMSE、nMAE 和预测区间覆盖率，并对 NWP 版本、观测缺失、夏令时和功率限幅进行记录。

## Web 人机界面

本地 HMI 位于 `web/`，采用与 SCADA 同源的**南极极光冰晶柔雾科幻工作台**风格（支持 14 套预设主题、`zh-CN` / `en-US` / `ru-RU` 三语实时切换、4 分组手风琴导航、左栏内嵌/悬浮/显示/隐藏与全屏自动收起、智能按页裁剪顶栏、11 大屏自动巡检轮播与 `Ctrl+K` 快捷速达），面向南极考察站高比例新能源电网调度，构建 **4 大业务分组 · 10 大主目录 · 11 套专属大屏主页面**：

- **【指挥总览】**
  1. **总览大屏**（`/system`）：当日 / 次日气象预测、新能源预测、负荷预测与实时信息全景第一屏（源荷/气象对比曲线、实时/最大/最小/平均/电量统计、全维误差矩阵与气象/新能源/负荷三域合格率仪表盘）
- **【数据与建模】**
  2. **数据源定义**（`/data-sources/overview` 三中心合并总大屏 + 3 大配置中心各自专属大屏与配置操作台）：
     - **多源数值天气预报中心**（`/data-sources/nwp/overview` + `/data-sources/nwp`）：唯一归口配置 Open-Meteo、Visual Crossing、Solcast、Meteoblue 与 NOAA GFS 开关/权重/刷新周期/API Key、一键拉取及 7 线同图精度对比
     - **本地微气象中心**（`/data-sources/micro/overview` + `/data-sources/micro`）：单站三尺度微气象模型定义、极地传感器质控、三要素观测展示、实测补录及本地修正 vs 公开 NWP 纠偏效果对比
     - **历史数据中心**（`/data-sources/history/overview` + `/data-sources/history`）：单点未知限电无监督物理上包络去污与模型定义、历史功率负荷展示及去污前后预测结果对比
  3. **预测点定义**（`/points/overview` + `/points`）：4 级全链数据血缘拓扑（多源公开 NWP → 本地微气象站 → 新能源预测点 → 负荷预测点），支持全网·组合·单机独立预测点五独立与单点三尺度模型定义
  4. **模型训练**（`/training/overview` + `/training`）：按独立预测点×三尺度批量预训练多种模型，自动继承绑定气象站本地微气象历史并应用历史数据中心单点去污与回溯参数
  5. **算法启动**（`/launch/overview` + `/launch`）：支持先同步多源 NWP 再批量启动预测（含多模型加权平均集成发布与预约执行）及自动定时调度任务管理
- **【监视与评估】**
  6. **实时监视**（`/realtime-monitor/overview` + `/realtime-monitor`）：专注单点「周前 / 日前 / 日内 / 实时」四线同图与 8 种时间维度（当时/当日/当月/当年 + 指定时刻/日期/月份/年份）实时误差追踪
  7. **统计分析**（`/stats/overview` + `/stats`）：专属大屏同屏展「当日各时刻 + 当月各日 + 当年各月」三周期对比与三周期合格率仪表盘；操作台按日各时刻/按月各日/按年各月精查预测 vs 实时全维指标与 CSV 导出
  8. **预测评价**（`/evaluation/overview` + `/evaluation`）：多模型横向曲线对比、RMSE/MAE 棒图、预测-实测散点图、正负残差柱状图、合格率动态仪表盘、自定义/自动权重多模型加权平均发布与一键滚动修正
- **【系统运维】**
  9. **参数配置**（`/settings`）：全局默认融合策略、限电去污默认参数、本地微气象接入状态与 SQLite 数据仓监控
  10. **运行日志**（`/logs`）：运行状态环形图、各周期执行频次柱图与预测运行/模型训练/滚动修正/弃电事件四维日志审计与 CSV 导出

前后端采用清晰模块化分层：后端将大屏聚合、多源对比与周期统计服务抽离至 `src/forecast_pipeline/analytics.py`，`scripts/serve_web.py` 专注 HTTP 路由、缓存与调度执行；前端拆分为 6 个职责单一的视图模块（`views-home.js`、`views-datasources.js`、`views-modeling.js`、`views-monitor.js`、`views-stats.js`、`views-eval-admin.js`）。

启动本地服务：

```powershell
cd D:\codex\forecast
python scripts\serve_web.py --port 18765
```

打开 `http://127.0.0.1:18765/`。服务同时提供 `GET /api/daily-dashboard`、`GET /api/stats-overview`、`GET /api/period-stats`、`GET /api/overview`、`GET /api/nwp-compare`、`POST /api/nwp-fetch`、`GET /api/micro-weather`、`POST /api/micro-weather/config`、`GET /api/history-center`、`POST /api/history-center/config`、`GET /api/realtime-monitor`、`GET /api/dispatch-input?horizon=day_ahead&format=json|csv` 及 `POST /api/ensemble/compare` 接口（内置 GZIP 压缩与写失效热点缓存）。

## SQLite 数据库

服务使用 `D:\codex\sqldb\realtime\forecast\forecast.db` 作为界面展示和后台计算的共享数据存储。首次使用时运行：

```powershell
cd D:\codex\forecast
python scripts\init_forecast_db.py
```

初始化会创建 schema、默认预测点、Open-Meteo/NOAA NWP 数据源配置，并把示例周前预测写入数据库。开发环境如需重建，可使用 `python scripts\init_forecast_db.py --reset`。数据库包含预测点、全网/场站/单机对象目录、预测任务运行记录、气象历史/实时观测、缓存的 NWP 原始预测、NWP/融合天气预测、新能源与负荷测量、可发功率与弃电事件、光伏/风电/负荷预测结果、NWP 数据源、任务配置、模型注册、训练运行、滚动更新、自动调度和结果评估表。服务 API `/api/health`、`/api/points`、`/api/objects`、`/api/forecast`、`/api/nwp-forecasts`、`/api/runs`、`/api/weather-observations`、`/api/energy-measurements`、`/api/curtailment-events` 和 `/api/curtailment-summary` 均读写这套 SQLite 数据。天气运行会优先使用缓存 NWP，缓存不足时请求 Open-Meteo，并使用本地微气象观测做滚动偏差修正。生产环境应同时备份 `forecast.db`、`forecast.db-wal` 和 `forecast.db-shm` 文件。可通过环境变量 `FORECAST_DB_PATH` 覆盖默认路径。

模型和任务闭环还包括：

- `POST /api/train`：按 `object_id/object_ids` 对全网、场站或单机训练模型；默认使用混合特征 Ridge（天气、15 分钟周期、周周期、滞后值和滚动统计量），并保存模型版本、容量边界、系数文件、训练样本数和验证指标。`strategy=ridge_baseline` 可切回简化基线。
- `POST /api/model-update`：按选定对象的最近窗口执行滚动更新，登记 `model_updates` 更新记录，并保留对象级模型版本。
- `POST /api/run`：人工启动或指定未来启动时刻；支持 `object_id/object_ids` 选择全网、场站或单机对象，也兼容 `point_id/point_ids`；支持小时前、超短期、日前和周前周期。多对象立即任务使用有界并行执行，减少等待时间；任务会生成预测、写入 `forecast_runs` 并创建后评估记录。
- `GET /api/forecast`：支持 `point_id`、`object_id`、`run_id`、`horizon`、`kind` 和 `limit` 查询参数；`kind=weather|energy|combined` 区分预测模块。只传 `run_id` 即可恢复运行范围；显式冲突的点位、对象或周期返回 400。最新结果查询也返回实际运行编号，便于追溯与导出。
- `GET /api/runs`：支持 `status`、`point_id`、`object_id`、`horizon` 和 `limit` 筛选运行记录；`POST /api/run/retry` 可重试失败任务。
- `POST /api/evaluate-pending`：批量刷新待实测评估；同一运行会复用最新评估记录，避免重复计数。
- `GET/POST /api/schedules`：配置自动定时预测；服务内置调度线程按 `next_run_at` 和 `cadence_minutes` 执行任务。
- `GET /api/evaluations`、`POST /api/evaluate`：将预测与同点位实测值按 15 分钟时间戳对齐，计算 MAE、RMSE、BIAS 和 nMAE；实际值尚未到达时记录为 `pending`，补齐后可再次评估。

对应 Web 页面位于“预测任务”和“模型管理”目录：自动定时预测、模型离线训练、模型滚动更新、历史运行和预测结果后评估。人工启动支持对象全选/清空，天气、能源和功率结果页面支持直接导出 CSV；模型工件默认写入 `data/models/`。

也可以不启动 Web 服务直接训练：

```powershell
python scripts\train_model.py --point P001 --kind combined --horizon day_ahead
python scripts\train_model.py --point P001 --kind energy --mode rolling --window-size 672
```

当本地观测表已有不少于 64 个完整的 15 分钟历史样本时，训练和运行任务优先使用 SQLite 中的真实观测；样本不足时使用 `demo_week_ahead_forecast.csv` 作为可审计的离线兜底。只有带有明确弃电标记或原因的历史记录才会在训练前用可发功率替换被确认限发污染的实际出力；仅有可发功率差值的记录继续按实测出力使用并标注为未知，避免把未证实的差值当成调度限制造成的低功率；预测时同时应用对象容量边界，防止单机或场站结果超过物理上限。数值天气预报先按 15 分钟重采样，再用最近本地观测误差进行滚动偏差修正；小时前和超短期保持本地观测优先，日前与周前使用 NWP 趋势和历史周期特征。服务会缓存示例数据、模板数据和近期拟合模型；相同对象、完整历史数据和容量约束不变时可复用模型；任意历史位置的补录或订正都会使缓存失效。同一输入的并发请求共享一次拟合，不同对象可并行拟合，缓存最多保留 16 个模型。接入生产采集后，可通过 `/api/weather-observations` 和 `/api/energy-measurements` 持续写入历史/实时数据，训练、滚动更新和后评估会自动切换到真实数据。

本轮算法采用批量特征构建和预分配递推数组，减少逐行 pandas 操作；实测查询按时间范围在 SQLite 端过滤，多对象离线训练最多并发 4 个独立对象。验证方法、离线对照耗时和数据限制见 [优化验证记录](docs/optimization-20261118.md)。

气象预测功能单独覆盖风速、天气温度和太阳辐射：气象预测总览显示未来 15 分钟关键值、未来 24 小时曲线、NWP 与本地站点状态；NWP 资料配置维护主备模型、刷新周期和变量映射；本地观测管理维护站点、采集变量和质量；气象预测运行支持单独执行融合、偏差修正和质量检查；误差评估提供 MAE、RMSE、BIAS 和滚动趋势。曲线、明细、质量和误差趋势使用同一页面内的分页标签，每个标签只展示一个功能面板。

## 来源链接

- https://github.com/williamhobbs/hefty
- https://github.com/OpenSTEF/OpenSTEF
- https://github.com/openclimatefix/Open-Source-Quartz-Solar-Forecast
- https://github.com/erc-fhv/loadforecasting
- https://github.com/PandoroML/LOAF
