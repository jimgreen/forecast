"""生成《南极考察站高比例新能源预测平台 · 软件说明书》独立单文件 HTML 与原生矢量 PDF。

特点：
1. 全篇共 11 章，语言平实直白，面向一线值班员、调度员与开发维护人员；
2. 内嵌 12 张全站模块实景截图 + 第 6 章 6 大实战教学 21 步「一步一图」专属操作截图（全部 Base64 内嵌，离线双击永不裂图）；
3. 自动调用本机无头 Microsoft Edge / Google Chrome 输出原生矢量中文 PDF（docs/software-manual.pdf）。
"""

from __future__ import annotations

import argparse
import base64
import html
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "src") not in sys.path:
    sys.path.insert(0, str(ROOT / "src"))

from forecast_pipeline import config as app_config  # noqa: E402

DOCS_DIR = ROOT / "docs"
ASSETS_DIR = DOCS_DIR / "manual_assets"
HTML_OUT = DOCS_DIR / "software-manual.html"
PDF_OUT = DOCS_DIR / "software-manual.pdf"

_B64_CACHE: dict[str, str] = {}


def _img_data_uri(filename: str) -> str:
    if filename not in _B64_CACHE:
        path = ASSETS_DIR / filename
        if not path.is_file():
            raise FileNotFoundError(f"缺少说明书截图文件: {path}")
        _B64_CACHE[filename] = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:image/png;base64,{_B64_CACHE[filename]}"


def _embed_img(filename: str, fig_no: str, caption: str) -> str:
    uri = _img_data_uri(filename)
    return (
        f'<figure class="shot-fig">'
        f'  <img src="{uri}" alt="{html.escape(caption)}" decoding="sync">'
        f'  <figcaption><strong>{html.escape(fig_no)}</strong> {html.escape(caption)}</figcaption>'
        f'</figure>'
    )


def _step_card(step_no: str, title: str, desc_html: str, filename: str, fig_no: str, caption: str) -> str:
    uri = _img_data_uri(filename)
    return f"""
    <div class="step-card">
      <div class="step-head">
        <span class="step-num">{html.escape(step_no)}</span>
        <span class="step-title">{html.escape(title)}</span>
      </div>
      <div class="step-desc">{desc_html}</div>
      <figure class="shot-fig step-fig">
        <img src="{uri}" alt="{html.escape(caption)}" decoding="sync">
        <figcaption><strong>{html.escape(fig_no)}</strong> {html.escape(caption)}</figcaption>
      </figure>
    </div>
    """


ARCH_SVG = """
<svg class="arch-svg" viewBox="0 0 960 360" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="系统总体架构图">
  <defs>
    <linearGradient id="gTop" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#0ea5e9"/><stop offset="100%" stop-color="#0284c7"/>
    </linearGradient>
    <linearGradient id="gMid" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#0f766e"/><stop offset="100%" stop-color="#0d9488"/>
    </linearGradient>
    <linearGradient id="gBot" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#334155"/><stop offset="100%" stop-color="#1e293b"/>
    </linearGradient>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#475569"/>
    </marker>
  </defs>

  <rect x="16" y="14" width="928" height="72" rx="10" fill="#f0f9ff" stroke="#0284c7" stroke-width="1.5"/>
  <rect x="16" y="14" width="140" height="72" rx="10" fill="url(#gTop)"/>
  <text x="86" y="46" text-anchor="middle" fill="#fff" font-size="13" font-weight="700">Web 操作界面</text>
  <text x="86" y="64" text-anchor="middle" fill="#e0f2fe" font-size="11">浏览器直接打开</text>
  <g font-size="11.5" fill="#0f172a" font-weight="600">
    <rect x="172" y="26" width="112" height="48" rx="6" fill="#fff" stroke="#bae6fd"/>
    <text x="228" y="47" text-anchor="middle">全景大屏 / 总览</text>
    <text x="228" y="64" text-anchor="middle" font-size="10" fill="#475569">/screen · /home</text>

    <rect x="296" y="26" width="142" height="48" rx="6" fill="#fff" stroke="#bae6fd"/>
    <text x="367" y="47" text-anchor="middle">点位定义 &amp; 录数</text>
    <text x="367" y="64" text-anchor="middle" font-size="10" fill="#475569">/points · NWP赛马/SAMP</text>

    <rect x="450" y="26" width="148" height="48" rx="6" fill="#fff" stroke="#bae6fd"/>
    <text x="524" y="47" text-anchor="middle">模型训练 &amp; 算法启动</text>
    <text x="524" y="64" text-anchor="middle" font-size="10" fill="#475569">/training · /launch</text>

    <rect x="610" y="26" width="160" height="48" rx="6" fill="#fff" stroke="#bae6fd"/>
    <text x="690" y="47" text-anchor="middle">监视 / 统计 / 精度评价</text>
    <text x="690" y="64" text-anchor="middle" font-size="10" fill="#475569">四线对比 · 多模型定权</text>

    <rect x="782" y="26" width="148" height="48" rx="6" fill="#fff" stroke="#bae6fd"/>
    <text x="856" y="47" text-anchor="middle">设置 / 日志 / 说明书</text>
    <text x="856" y="64" text-anchor="middle" font-size="10" fill="#475569">/settings · /logs · /docs</text>
  </g>

  <line x1="480" y1="86" x2="480" y2="112" stroke="#475569" stroke-width="1.6" marker-end="url(#arr)"/>
  <text x="492" y="103" font-size="10.5" fill="#475569">HTTP / JSON 接口 (127.0.0.1:18765) · 自动 Gzip 压缩</text>

  <rect x="16" y="116" width="928" height="104" rx="10" fill="#f0fdfa" stroke="#0d9488" stroke-width="1.5"/>
  <rect x="16" y="116" width="140" height="104" rx="10" fill="url(#gMid)"/>
  <text x="86" y="160" text-anchor="middle" fill="#fff" font-size="13" font-weight="700">Python 预测服务</text>
  <text x="86" y="179" text-anchor="middle" fill="#ccfbf1" font-size="11">周前 / 日前 / 日内</text>

  <g font-size="11" fill="#0f172a">
    <rect x="172" y="128" width="176" height="80" rx="6" fill="#fff" stroke="#99f6e4"/>
    <text x="260" y="147" text-anchor="middle" font-weight="700" fill="#0f766e">多源天气比武与纠偏</text>
    <text x="260" y="165" text-anchor="middle">5 路 NWP 按要素 1/RMSE² 定权</text>
    <text x="260" y="181" text-anchor="middle">≥3 源异常值 MAD 自动剔除</text>
    <text x="260" y="197" text-anchor="middle">本地微气象校准想开就开</text>

    <rect x="360" y="128" width="188" height="80" rx="6" fill="#fff" stroke="#99f6e4"/>
    <text x="454" y="147" text-anchor="middle" font-weight="700" fill="#0f766e">5 套算法(含GBDT) + P10/50/90</text>
    <text x="454" y="165" text-anchor="middle">混合特征岭回归 / 物理基线</text>
    <text x="454" y="181" text-anchor="middle">周期相似日 / 分段非线性增强</text>
    <text x="454" y="197" text-anchor="middle">24 维特征 · 训练期防偷看答案</text>

    <rect x="560" y="128" width="182" height="80" rx="6" fill="#fff" stroke="#99f6e4"/>
    <text x="651" y="147" text-anchor="middle" font-weight="700" fill="#0f766e">发电与负荷硬规矩</text>
    <text x="651" y="165" text-anchor="middle">未知限电 P85 上包络去污</text>
    <text x="651" y="181" text-anchor="middle">半夜没太阳光伏强制归零</text>
    <text x="651" y="197" text-anchor="middle">风/光/荷不超装机 · 零串库</text>

    <rect x="754" y="128" width="176" height="80" rx="6" fill="#fff" stroke="#99f6e4"/>
    <text x="842" y="147" text-anchor="middle" font-weight="700" fill="#0f766e">后台定时排班 &amp; 算分</text>
    <text x="842" y="165" text-anchor="middle">6 条默认三尺度定时任务</text>
    <text x="842" y="181" text-anchor="middle">48h 自动切当前 UTC 起报</text>
    <text x="842" y="197" text-anchor="middle">实测到库自动对账算合格率</text>
  </g>

  <line x1="295" y1="220" x2="295" y2="250" stroke="#475569" stroke-width="1.6" marker-end="url(#arr)"/>
  <line x1="555" y1="220" x2="555" y2="250" stroke="#475569" stroke-width="1.6" marker-end="url(#arr)"/>
  <line x1="810" y1="220" x2="810" y2="250" stroke="#475569" stroke-width="1.6" marker-end="url(#arr)"/>

  <rect x="16" y="254" width="928" height="92" rx="10" fill="#f8fafc" stroke="#334155" stroke-width="1.5"/>
  <rect x="16" y="254" width="140" height="92" rx="10" fill="url(#gBot)"/>
  <text x="86" y="295" text-anchor="middle" fill="#fff" font-size="13" font-weight="700">三个 SQLite 库</text>
  <text x="86" y="314" text-anchor="middle" fill="#cbd5e1" font-size="11">兼容 RTDB Native</text>

  <g font-size="11" fill="#0f172a">
    <rect x="172" y="266" width="244" height="68" rx="6" fill="#fff" stroke="#cbd5e1"/>
    <text x="294" y="285" text-anchor="middle" font-weight="700" fill="#15803d">renewgen.db（新能源库 + 主台账）</text>
    <text x="294" y="302" text-anchor="middle" font-size="10.2" fill="#334155">风光实测/预测、弃电记录</text>
    <text x="294" y="318" text-anchor="middle" font-size="10.2" fill="#334155">点位表、模型表、运行与评价表</text>

    <rect x="430" y="266" width="244" height="68" rx="6" fill="#fff" stroke="#cbd5e1"/>
    <text x="552" y="285" text-anchor="middle" font-weight="700" fill="#b45309">load.db（负荷独立分库）</text>
    <text x="552" y="302" text-anchor="middle" font-size="10.2" fill="#334155">负荷实测 / 负荷预测</text>
    <text x="552" y="318" text-anchor="middle" font-size="10.2" fill="#334155">纯负荷点只写这里，不串新能源库</text>

    <rect x="688" y="266" width="242" height="68" rx="6" fill="#fff" stroke="#cbd5e1"/>
    <text x="809" y="285" text-anchor="middle" font-weight="700" fill="#0369a1">weather.db（气象独立分库）</text>
    <text x="809" y="302" text-anchor="middle" font-size="10.2" fill="#334155">微气象实测、5 源 NWP、气象预测</text>
    <text x="809" y="318" text-anchor="middle" font-size="10.2" fill="#334155">模型权重另存为 docs/models/*.json</text>
  </g>
</svg>
"""


def build_html() -> str:
    today_str = datetime.now().strftime("%Y-%m-%d")

    # 第 5 章：19 张全站模块实景截图（含顶栏定制、备用曲线、负荷点位、气象 SAMP、滚动审计、弃电事件与 AI 控制台）
    fig_topbar = _embed_img("manual_00_topbar_prefs.png", "图 5-0", "顶栏通用操作与主题/三语弹层：支持 14 套深浅主题瞬切、中/英/俄三语切换、电子钟 UTC/北京时间一键切换、AI 助手与说明书下载入口。")
    fig_screen = _embed_img("manual_01_screen.png", "图 5-1", "全景大屏（/screen）：一屏看全站风光发了多少、负荷用了多少、三个库各自存了多少数据。")
    fig_screen_res = _embed_img("manual_01b_screen_reserve.png", "图 5-1b", "全景大屏 · 备用视角 + P10-P90 置信带：点选「备用」与「P10-90」即可直看每 15 分钟建议储能旋转备用裕度（storage_reserve_kw）曲线。")
    fig_home = _embed_img("manual_02_home.png", "图 5-2", "预测总览（/home）：切到气象域后，单看秦岭主站 P008 今日的风速、气温、辐射变化曲线。")
    fig_pts_map = _embed_img("manual_03_points_wx_map.png", "图 5-3", "点位定义（/points · 气象域）：左边选站，右上表直接切换「微气象校准（启用/关闭）」，下面看恩克斯堡岛站位地图。")
    fig_pts_nwp = _embed_img("manual_04_points_wx_nwp.png", "图 5-4", "点位定义 · NWP 赛马页：5 个公开天气源加上「★ 多源 NWP 加权融合」同图对比，点「★ 自动定权」直接算最优权重。")
    fig_pts_ren = _embed_img("manual_05_points_ren_dev.png", "图 5-5", "点位定义（/points · 新能源域）：勾选站区风机和光伏设备，点「同步装机」自动算总容量，右边配好三个周期的默认模型。")
    fig_pts_load = _embed_img("manual_05b_points_load_cfg.png", "图 5-5b", "点位定义（/points · 负荷域）：勾选交流/直流/氢能负荷支路，点「同步负荷」汇总额定负荷并配置三尺度默认模型。")
    fig_pts_wx_samp = _embed_img("manual_05c_points_wx_samp.png", "图 5-5c", "点位定义（/points · 气象域 SAMP 历史实测）：支持风速/气温/辐射分项切换、拖拽曲线微调与 15 分钟二维矩阵直填入库。")
    fig_training = _embed_img("manual_06_training.png", "图 5-6", "模型训练（/training）：选好算法和天数点「▶ 训练并落盘」，左表看每个版本是「微气象校准」还是「纯 NWP」，随时切换生效版本。")
    fig_launch = _embed_img("manual_07_launch.png", "图 5-7", "算法启动（/launch）：左边勾点位，上面选周前/日前/日内点「▶ 启动预测」；下面管定时计划，也能行内直接点「执行」马上跑一次。")
    fig_monitor = _embed_img("manual_08_monitor.png", "图 5-8", "预测监视（/realtime-monitor）：把实时值和日内、日前、周前三条预测线画在一张图上，右下角直接看三尺度误差有没有越来越小。")
    fig_stats = _embed_img("manual_09_stats.png", "图 5-9", "周期统计（/stats）：按日、按月、按年汇总发电量、用电量和平均偏差，方便写运行月报。")
    fig_eval = _embed_img("manual_10_evaluation.png", "图 5-10", "精度评价（/evaluation）：5 套算法（含 GBDT 梯度提升树）同场比误差，主图支持一键显隐 P10–P90 概率置信带并显示 80% 区间覆盖率，新能源支持切「光伏 / 风电」，气象支持切「校准开关 + 三要素」，调好权重直接「★ 发布集成」。")
    fig_settings = _embed_img("manual_11_settings.png", "图 5-11", "数据仓与设置（/settings）：集中改全站默认参数与定时自动滚动更新（24h/3d/7d、防退化守卫），下面直接看各气象站 1/RMSE² 自动定权结果和本地测站清单，右边盯紧三个库的数据条数。")
    fig_logs = _embed_img("manual_12_logs.png", "图 5-12", "运行日志（/logs）：上面三张图看成功率和跑得最多的点位，下面按域、点位、状态一键筛查每次预测用了哪个模型文件。")
    fig_logs_rolling = _embed_img("manual_12b_logs_rolling.png", "图 5-12b", "运行日志 · 滚动修正（防退化守卫审计）：完整记录每次自动/手动重训的策略、南极季相、新旧 MAE 对比及守卫判定（已切新版 / 防退化保旧）。")
    fig_logs_curtail = _embed_img("manual_12c_logs_curtailment.png", "图 5-12c", "运行日志 · 弃电事件台账：按业务域、点位与状态筛选已确认限电事件，支持一键导出 CSV 归档。")
    fig_ai = _embed_img("manual_13_ai_assistant.png", "图 5-13", "AI 调度控制台浮窗（DeepSeek + Agent Harness）：8 向自由缩放与风格跟随主画面，左侧历史指令栏支持筛选与二次确认删除，右侧支持「日志 / 结果 / 分屏」三态切换，底部集成等候序列排队、实时插入与高危写库审批门禁。")
    fig_mcp_stats = _embed_img("manual_14_ai_stats_mcp.png", "图 9-1", "50+ 高并发 AI 运行态势与官方 MCP 实测响应：展示 GET /api/ai/stats（512 会话池、1024 审批池、128 长连接池、独立 ai_history.db WAL 分库）、GET /api/health 与 14 个 MCP 工具安全分级。")

    # 第 6 章：6 大实战示例教学（21 个步骤，每一步都配专属高清截图）
    tut1_steps = "".join([
        _step_card(
            "步骤 1 / 4",
            "打开新增点位窗口，填好基本档案",
            "<p>顶部切到<strong>「新能源预测」</strong>，左边进<strong>「点位定义」</strong>，点点位树右上角<strong><code>＋ 新增</code></strong>。弹出表单后填编号（如 <code>P010</code>）、名称（<code>屋顶光伏二期 PV-002</code>）、粒度选<strong>单机</strong>、绑定气象站选 <code>P008</code>、SAMP 点位填 <code>samp_renewgen_p010</code>，保存后会立刻出现在左边树里。</p>",
            "tut_1_1_add_point_modal.png",
            "图 6-1",
            "新增点位弹窗：点位编号全网查重，气象输入和粒度全部采用下拉选择，减少手工输错。",
        ),
        _step_card(
            "步骤 2 / 4",
            "勾选站区设备，一键同步装机容量并保存默认模型",
            "<p>在左边点位树选中新建或待改点位（以 <code>P001</code> 为例），下面保持在<strong>「设备与参数」</strong>页签。在左栏设备树勾选归属该点位的风机/光伏逆变器，点工具栏<strong><code>同步装机</code></strong>（上方摘要表的风/光装机数字会马上刷新），在右栏选好周前/日前/日内默认算法后点<strong><code>保存配置</code></strong>落库。</p>",
            "manual_05_points_ren_dev.png",
            "图 6-2",
            "设备树多选与装机同步：不用自己拿计算器累加每台设备功率，勾选完点一下即可汇总装机。",
        ),
        _step_card(
            "步骤 3 / 4",
            "切到「历史实测 (SAMP)」查看和微调新能源分项曲线",
            "<p>点右侧子标签<strong><code>历史实测 (SAMP)</code></strong>。如果是既有风机又有光伏的混合站（如 <code>P001</code>），工具栏会自动给出<strong><code>总出力 / 风电 / 光伏</code></strong>三个切换按钮；纯风电或纯光伏点则直接锁定对应单列。你可以直接用鼠标拖曲线改数，或在下面的小时×分钟表格里敲数字，改完点<strong><code>保存入库</code></strong>。</p>",
            "tut_1_3_samp_ren_p001.png",
            "图 6-3",
            "新能源 SAMP 历史实测编辑页：上方曲线和下方 15 分钟二维矩阵双向实时联动。",
        ),
        _step_card(
            "步骤 4 / 4",
            "新投运点位库里没数据？一键新建 96 点空白录入表",
            "<p>如果选中的是刚建好的点位（例如还没有历史实测的 <code>P005</code>），页面会提示暂无记录并给出日期框和<strong><code>＋ 新建 96 点录入表</code></strong>按钮。选好日期点一下，立刻生成 00:00~23:45 共 96 个点位草稿（此时还没写库，放心拖曲线或填表），确认无误后再点右上角<strong><code>保存入库</code></strong>。</p>",
            "tut_1_4_samp_blank_draft.png",
            "图 6-4",
            "空点位新建 96 点录入草稿：顶部状态亮出「新建待入库」，支持鼠标拖拽整条曲线快速补录。",
        ),
    ])

    tut2_steps = "".join([
        _step_card(
            "步骤 1 / 4",
            "进入 NWP 赛马页，先拉最新预报再看风速谁最准",
            "<p>顶部切到<strong>「气象预测」</strong> → 左边进<strong>「点位定义」</strong> → 选 <code>P008 秦岭主站自动气象站</code> → 点子标签<strong><code>NWP 预报数据</code></strong>。保持<strong><code>赛马</code></strong>模式和<strong><code>风速</code></strong>，先点右上角<strong><code>⚡ 拉取 NWP</code></strong>把 5 个机构最新预报抓回来，再看下面 6 行排行表里谁的 MAE、RMSE 最低。</p>",
            "manual_04_points_wx_nwp.png",
            "图 6-5",
            "风速 5 源赛马视图：支持切换周前 7d / 日前 24h / 日内 4h，6 行排行表一屏看全，无需来回滚动。",
        ),
        _step_card(
            "步骤 2 / 4",
            "切到「辐射」和「气温」，点「★ 自动定权」让系统按要素打分",
            "<p>风速准的机构，太阳辐射不一定准。点工具栏的<strong><code>辐射</code></strong>切换查看太阳辐射 5 路曲线，然后直接点右上角<strong><code>★ 自动定权</code></strong>。后台会把 5 个源的历史预报和本地实测逐点对齐，按 <code>1/RMSE²</code> 给风速、气温、辐射<strong>分别</strong>算出最优权重并存进数据库。</p>",
            "tut_2_2_nwp_race_solar.png",
            "图 6-6",
            "太阳辐射 5 源赛马视图：各气象源辐射差异一目了然，自动定权后会按各自强项分配权重。",
        ),
        _step_card(
            "步骤 3 / 4",
            "发现某个天气源个别时段明显离谱？切「编辑」态人工修点",
            "<p>平时有 ≥3 个源时，单点离谱值会被后台 MAD 熔断自动踢掉；如果你想手动修某一路天气数据，点工具栏的<strong><code>编辑</code></strong>，下拉选定对应信源，就能在曲线上拖动或在小时×分钟表格里改完点<strong><code>保存入库</code></strong>。</p>",
            "tut_2_3_nwp_edit_matrix.png",
            "图 6-7",
            "单源 NWP 精细编辑态：下拉框实时显示每个源当前的融合权重占比，下方表格无缝内嵌编辑。",
        ),
        _step_card(
            "步骤 4 / 4",
            "去「数据仓与设置」总览全站自动定权结果",
            "<p>打开左侧<strong>「数据仓与设置」</strong>，在左下方<strong>「多源 NWP 自动定权概况 (1/RMSE²)」</strong>表里，可以一眼看清 <code>P008</code> 和 <code>P009</code> 的风速、气温、辐射各自是谁占主导权重；以后随时点行尾的<strong><code>赛马 →</code></strong>就能一键跳回对应气象站的赛马页。</p>",
            "manual_11_settings.png",
            "图 6-8",
            "设置页 NWP 自动定权总览：两个气象站三要素主导信源与权重一目了然，右边同步盯紧三库行数。",
        ),
    ])

    tut3_steps = "".join([
        _step_card(
            "步骤 1 / 3",
            "先把「校准」设为关闭，看纯公开 NWP 的原始误差",
            "<p>切到<strong>「气象预测」</strong>域 → 进<strong>「精度评价」</strong> → 选中 <code>P008</code> 并切到有实测数据的日期（例如点表格里的 <code>库内最新</code> 跳到 <code>2025-04-01</code>）。在左上角下拉框选<strong><code>校准: 关闭</code></strong>，记下此时纯公开 NWP 的风速误差：集成 <code>MAE = 0.392 m/s</code>、<code>R² = 0.895</code>。</p>",
            "tut_3_1_eval_wx_cal_off.png",
            "图 6-9",
            "校准关闭（纯公开 NWP）验证结果：风速集成 MAE 为 0.392 m/s，R² 为 0.895，散点分布相对发散。",
        ),
        _step_card(
            "步骤 2 / 3",
            "在同一页面切为「校准: 启用」，亲眼看误差降了多少",
            "<p>不动日期和点位，把左上角下拉框改成<strong><code>校准: 启用</code></strong>。系统立刻用本地微气象历史实测对 NWP 做偏差学习并重算：风速集成误差从 <code>0.392 m/s</code> 直接降到 <strong><code>0.095 m/s</code></strong>，<code>R²</code> 从 <code>0.895</code> 升到 <strong><code>0.991</code></strong>，左下散点紧贴 <code>y = x</code> 基准线。</p>",
            "tut_3_2_eval_wx_cal_on.png",
            "图 6-10",
            "校准启用（叠加本地微气象 MOS 校准）验证结果：风速 MAE 下降 75%，R² 达到 0.991。",
        ),
        _step_card(
            "步骤 3 / 3",
            "按现场传感器健康情况，在「点位定义」一键决定开或关",
            "<p>确认校准效果好，就在气象域<strong>「点位定义」</strong>的摘要表里保持该站<strong><code>微气象校准：启用</code></strong>；哪天现场风杯结冰或探头维修失真，只要点一下这个绿色徽标改成<strong><code>关闭</code></strong>，全站马上退回纯公开多源 NWP，不会把坏数据带进模型。</p>",
            "manual_03_points_wx_map.png",
            "图 6-11",
            "气象点位摘要表「微气象校准」列：单点一键启停落盘，不需要停服改配置文件。",
        ),
    ])

    tut4_steps = "".join([
        _step_card(
            "步骤 1 / 3",
            "在「新能源预测」域给 P001 训练一套「分段非线性增强」模型",
            "<p>顶部选<strong>「新能源预测」</strong> → 进<strong>「模型训练」</strong> → 左边选混合站 <code>P001</code>，右上策略选<strong><code>分段非线性增强</code></strong>、训练窗选 <code>30 天</code>（后台自动按 <code>30 × 96 = 2880</code> 步处理），点<strong><code>▶ 训练并落盘</code></strong>。这套模型只训 <code>pv_power_kw</code> 和 <code>wind_power_kw</code>，写上「新能源」域标签。</p>",
            "tut_4_1_train_ren_p001.png",
            "图 6-12",
            "新能源域 P001 模型训练页：台账展示算法策略、周期、特性徽标、MAE 和生效状态。",
        ),
        _step_card(
            "步骤 2 / 3",
            "切到「负荷预测」域给同一个 P001 训练「周期相似日加权」",
            "<p>顶部切到<strong>「负荷预测」</strong> → 同样选中 <code>P001</code>，这次策略选<strong><code>周期相似日加权</code></strong>，点<strong><code>▶ 训练并落盘</code></strong>。新模型只训 <code>load_kw</code>（受 260 kW 上限约束），挂在「负荷」域下——<strong>绝不会把刚才新能源域的生效模型顶成归档</strong>。</p>",
            "tut_4_2_train_load_p001.png",
            "图 6-13",
            "负荷域 P001 模型训练页：负荷域独立维护自己的生效模型版本，与新能源域完全隔离。",
        ),
        _step_card(
            "步骤 3 / 3",
            "去「算法启动」核对各点生效模型并按域独立启动",
            "<p>进入负荷域<strong>「算法启动」</strong>，左边点位树每个点位下面都会写明当前挂的是哪个磁盘生效模型（或在线兜底）。勾选点位点<strong><code>▶ 启动预测</code></strong>，负荷域只会把算出的负荷写进 <code>load.db</code>，绝不往 <code>renewgen.db</code> 串写一行垃圾数据。</p>",
            "tut_4_3_launch_load.png",
            "图 6-14",
            "负荷域算法启动页：支持勾选全网/分区/单体负荷批量计算，并可指定历史归档模型做回放对比。",
        ),
    ])

    tut5_steps = "".join([
        _step_card(
            "步骤 1 / 3",
            "在「算法启动」切换周前 / 日前 / 日内（或直接点定时计划「执行」）",
            "<p>进<strong>「算法启动」</strong>，左边勾选要算的点位，上面依次切<strong><code>周前 7d</code></strong>（672 点）、<strong><code>日前 24h</code></strong>（96 点）、<strong><code>日内 4h</code></strong>（16 点）并点<strong><code>▶ 启动预测</code></strong>。懒得手动勾点位时，直接在左下方「自动定时计划」表里点对应行的<strong><code>执行</code></strong>按钮，马上按计划跑一遍。</p>",
            "tut_5_1_launch_week_ahead.png",
            "图 6-15",
            "算法启动周前 7d 态：左下方定时计划表清晰列出覆盖点位（如 P008,P009）并带行内「执行」按钮。",
        ),
        _step_card(
            "步骤 2 / 3",
            "打开「预测监视」看四条线贴不贴、误差收不收敛",
            "<p>进<strong>「预测监视」</strong>，选好点位和日期（以新能源域 <code>P001</code> · <code>2025-04-07</code> 为例）。左上角四条线（绿实测、蓝日内、黄日前、紫周前）叠在一张图里；看右下角「误差矩阵」，正常情况下日内超短期误差最小、日前次之、周前略大，顶部绿标会直接算出日内比周前 RMSE 降了多少百分比。</p>",
            "manual_08_monitor.png",
            "图 6-16",
            "预测监视四线同图：顶部可单独开关任意一条曲线，支持当日/当月/当年步进和一键导出 CSV。",
        ),
        _step_card(
            "步骤 3 / 3",
            "切到纯风电点位 P002，验证变量自动裁剪与空日快速跳转",
            "<p>在左边点位树点一下纯风机群 <code>P002</code>：注意左上角监测变量下拉框<strong>自动只剩「风电出力 (kW)」</strong>，不会再出现无意义的光伏选项误导值班员；如果今天还没到实测或预测，工具栏会亮出蓝色<strong><code>库内最新 YYYY-MM-DD</code></strong>按钮，点一下直接跳到有数据的那一天。</p>",
            "tut_5_3_monitor_p002_wind.png",
            "图 6-17",
            "纯风电 P002 监视视图：下拉变量随点位装机自动裁剪，无数据时醒目提示一键跳库内最新日期。",
        ),
    ])

    tut6_steps = "".join([
        _step_card(
            "步骤 1 / 4",
            "在「精度评价」先看光伏 5 套算法的对比、置信带和散点图",
            "<p>切到<strong>「新能源预测」</strong> → 进<strong>「精度评价」</strong> → 选 <code>P001</code> 并跳到 <code>2025-04-07</code>，点击左上角<strong><code>光伏</code></strong>按钮。左边看 5 套算法虚线、绿色加权集成实线以及半透明 <code>P10–P90</code> 概率置信带的走势，顶部核对 80% 覆盖率，左下看散点图是否紧贴 <code>y = x</code> 对角线，右边核对每个算法的 MAE、RMSE 和 R²。</p>",
            "tut_6_1_eval_ren_pv.png",
            "图 6-18",
            "新能源精度评价 · 光伏视图：单点多目标自动出现「光伏 / 风电」切换，所有图表和指标表同步刷新。",
        ),
        _step_card(
            "步骤 2 / 4",
            "切到「风电」核对误差，微调权重并点击「★ 发布集成」",
            "<p>点左上角<strong><code>风电</code></strong>按钮查看风电预测精度。觉得自动算的权重还想微调？直接点右边「权重」列里的数字框改好（无多余外框，像 Excel 一样顺手），点<strong><code>应用</code></strong>预览效果，满意后点蓝色主按钮<strong><code>★ 发布集成</code></strong>，系统马上生成一条 <code>ENS-*</code> 正式集成结果入库。</p>",
            "tut_6_2_eval_ren_wind.png",
            "图 6-19",
            "新能源精度评价 · 风电视图：支持自动定权、表格内直接改权重与一键发布集成曲线。",
        ),
        _step_card(
            "步骤 3 / 4",
            "去「运行日志」按域筛查，确认每次计算到底用了哪个模型",
            "<p>进<strong>「运行日志」</strong>，在工具栏下拉选<strong><code>气象</code></strong>（或新能源/负荷、具体点位、仅失败），下面的「预测运行」表立刻过滤出对应记录。看<strong><code>使用模型</code></strong>那一列：绿色带编号的是加载了磁盘模型文件，灰色的是在线兜底；遇到失败记录直接点行尾<strong><code>重试</code></strong>。</p>",
            "tut_6_3_logs_filtered.png",
            "图 6-20",
            "运行日志 · 预测运行按域筛选：单行工具栏支持域/点位/状态三联筛选，导出 CSV 同步只导出当前筛选结果。",
        ),
        _step_card(
            "步骤 4 / 4",
            "切「模型训练」标签查训练台账，并用 API 把结果接给调度系统",
            "<p>点日志页签<strong><code>模型训练</code></strong>，可核查每次训练的归属域、产出模型编号、样本数和状态。外部微网能量管理系统（EMS）只需按下面三条命令即可直接拉取 96 点调度曲线或主动触发一次预测：</p>"
            "<pre><code># 1. 拉取 P001 日前 24h 调度输入曲线（JSON，含风光/负荷/净负荷/渗透率）\n"
            "curl \"http://127.0.0.1:18765/api/dispatch-input?point_id=P001&amp;horizon=day_ahead\"\n\n"
            "# 2. 导出 CSV 文件，直接喂给离线优化调度程序\n"
            "curl -o dispatch_p001_da.csv \"http://127.0.0.1:18765/api/dispatch-input?point_id=P001&amp;horizon=day_ahead&amp;format=csv\"\n\n"
            "# 3. 外部程序触发一次新能源域日前预测（自动读取各点当前生效模型）\n"
            "curl -X POST \"http://127.0.0.1:18765/api/run\" -H \"Content-Type: application/json\" ^\n"
            "  -d \"{{\\\"point_ids\\\":[\\\"P001\\\",\\\"P002\\\"],\\\"horizon\\\":\\\"day_ahead\\\",\\\"kind\\\":\\\"energy\\\",\\\"domain\\\":\\\"renewable\\\",\\\"trigger\\\":\\\"api\\\"}}\"</code></pre>",
            "tut_6_4_logs_train_tab.png",
            "图 6-21",
            "运行日志 · 模型训练标签页：完整追溯每一次离线训练或滚动更新的域、产出模型与样本数。",
        ),
    ])

    tut7_steps = "".join([
        _step_card(
            "步骤 1 / 6",
            "呼出 AI 控制台并打开 ⚙ 配置 DeepSeek 参数与连通测试",
            "<p>点击顶栏<strong><code>AI 助手</code></strong>或按快捷键 <code>Alt+A</code> 打开 AI 控制台浮窗（可拖拽四边/四角自由调尺寸，或点右上角最大化）。点击右上角<strong><code>⚙</code></strong>展开参数配置区：可选 <code>deepseek-chat</code> / <code>deepseek-reasoner</code>、设最大工具步数、填入 <code>DeepSeek API Key</code>（保存后数据库脱敏不回传明文），勾选<strong>「写库与高危操作需人工确认」</strong>后点<strong><code>测试连通</code></strong>与<strong><code>保存配置</code></strong>；无外网时留空即可直接使用「离线 Harness」。</p>",
            "tut_7_1_ai_config.png",
            "图 6-22",
            "AI 控制台 DeepSeek 配置面板：模型、步数、密钥脱敏、审批护栏开关与连通测试一站式配置。",
        ),
        _step_card(
            "步骤 2 / 6",
            "发送只读诊断指令，在左侧历史栏筛选并切「结果」页全幅浏览",
            "<p>依次发送「生成 P001 调度简报与储能备用建议」与「做 P001 五模型精度诊断」后，左侧<strong>历史指令栏</strong>会自动归档本终端所有指令，支持关键字/时间/状态三联筛选。点击顶部<strong><code>结果</code></strong>页签进入独立全幅结果页：清晰查看五模型 MAE/RMSE/R² 表格、<code>80% 置信带覆盖率 (PICP)</code> 与工具耗时轨迹，右上角可直接点<strong><code>‹ / ›</code></strong>切换上下份、打印、导出同主题 HTML 或全屏查看。</p>",
            "tut_7_2_ai_result_page.png",
            "图 6-23",
            "AI 控制台独立「结果」页：完整呈现五模型精度诊断表格、PICP 覆盖率、业务跳转与工具轨迹表。",
        ),
        _step_card(
            "步骤 3 / 6",
            "切换宽窗「分屏」并切换主画面浅色主题，验证风格 100% 同步跟随",
            "<p>点击顶部<strong><code>分屏</code></strong>页签即可同屏左看对话日志流、右看独立结构化结果页（中缝分隔条支持鼠标左右拖拽调比例）。在主页面顶栏将主题切换为浅色<strong>「极地冰蓝」</strong>后，AI 控制台浮窗、历史栏、表格、按钮与徽标会 100% 实时跟随转为浅色工程风格，深浅 14 套主题零割裂。</p>",
            "tut_7_3_ai_split_light.png",
            "图 6-24",
            "宽窗分屏 + 浅色「极地冰蓝」主题实景：左侧历史、中间日志流与右侧独立结果页无缝跟随主画面配色。",
        ),
        _step_card(
            "步骤 4 / 6",
            "任务执行期间连续发指令，使用底部「等候序列」排队、插入与删除",
            "<p>当一条诊断指令正在执行时，继续在输入框提交多条指令不会阻塞或丢失，而是自动进入底部<strong>「等候序列」</strong>托盘。队列内支持点击<strong><code>↑ / ↓</code></strong>或鼠标拖拽调整顺序、点击<strong><code>↳ 插入当前</code></strong>将补充要求实时注入当前推理步骤（<code>POST /api/ai/steer</code>）、点击<strong><code>✎</code></strong>撤回输入框修改、点击<strong><code>×</code></strong>移除队列项，或点底部红色<strong><code>中止</code></strong>按钮立即终止当前运行任务。</p>",
            "tut_7_4_ai_queue_steer.png",
            "图 6-25",
            "AI 控制台底部「等候序列」排队托盘：清晰展示排队序号、上下移、插入当前、撤回编辑、删除与运行中止。",
        ),
        _step_card(
            "步骤 5 / 6",
            "发起写库/高危指令时，核对人工审批卡片参数再决定执行或取消",
            "<p>点击快捷芯片<strong><code>触发日前预测</code></strong>（或要求训练新模型、发布集成、改 NWP 权重），Agent Harness 会在写库前强制暂停并弹出琥珀色<strong>「写库操作确认」</strong>卡片，完整列出将要写入的 <code>point_id</code>、<code>domain</code>、<code>horizon</code> 参数与影响范围。确认无误点<strong><code>确认执行</code></strong>才真实落库并刷新主画面；如需放弃直接点<strong><code>取消</code></strong>，数据库零改动。</p>",
            "tut_7_5_ai_approval_card.png",
            "图 6-26",
            "高危/写库人工审批门禁卡片：未人工确认前绝不落库，且按终端 client_id 严格隔离防止跨人越权审批。",
        ),
        _step_card(
            "步骤 6 / 6",
            "删除单条或清空历史指令，经模态二次确认防止误删",
            "<p>在左侧历史指令栏点击某条记录右上角的<strong><code>×</code></strong>（或点历史栏顶部清空按钮），系统强制弹出模态二次确认框并默认聚焦安全的<strong><code>取消</code></strong>按钮（按 <code>Esc</code> 也可直接关闭）；确认删除仅清理本终端在独立 <code>ai_history.db</code> 中的记录，绝不影响其他 50+ 在线值班员的历史与运行任务。</p>",
            "tut_7_6_ai_delete_confirm.png",
            "图 6-27",
            "历史指令删除模态二次确认弹层：标示目标指令名称，默认聚焦安全「取消」项防误操作。",
        ),
    ])

    tut8_steps = "".join([
        _step_card(
            "步骤 1 / 4",
            "打开顶栏偏好弹层，一键切换 14 套深浅主题与英文界面",
            "<p>点击顶栏右上角语言/主题胶囊按钮（如<strong><code>● 中</code></strong>），展开偏好设置弹层：上方三态按钮支持在<strong>中文 / English / Русский</strong>之间零刷新瞬切，下方 14 套深色/浅色工控主题色卡（含 8 套暗色科幻与 6 套浅色工程）点击即生效并自动记忆。</p>",
            "tut_8_1_theme_light_i18n_en.png",
            "图 6-28",
            "浅色「Arctic Frost（极地冰蓝）」+ 英文界面实景：顶部偏好弹层清晰陈列 14 套主题色卡与三语开关。",
        ),
        _step_card(
            "步骤 2 / 4",
            "切换俄文界面并点击顶栏电子钟一键切换 UTC / 北京时间 (UTC+8)",
            "<p>在偏好弹层切换<strong><code>Русский</code></strong>可体验完整俄语工控界面（零按钮溢出）；点击最右上角<strong>电子钟</strong>即可在 <code>UTC 协调世界时</code> 与 <code>北京时间 (UTC+8)</code> 之间一键切换，右下角弹出确认提示，全站曲线横轴与表格时间基准实时联动转换。</p>",
            "tut_8_2_i18n_ru_clock.png",
            "图 6-29",
            "俄语界面 + 点击电子钟切换至「北京时间 (UTC+8)」实景：右上角显示 UTC+8，右下角即时反馈提示。",
        ),
        _step_card(
            "步骤 3 / 4",
            "展开顶栏「说明书」下拉菜单，在线阅读或下载离线 HTML / PDF",
            "<p>点击顶栏<strong><code>说明书</code></strong>按钮展开下载菜单：提供<strong>「在线阅读说明书 (HTML)」</strong>、<strong>「下载 HTML 离线版」</strong>与<strong>「下载 PDF 印刷版」</strong>三个一键入口，断网拷贝至值班平板或直接 A4 双面打印装订均可清晰呈现。</p>",
            "tut_8_3_manual_dropdown.png",
            "图 6-30",
            "顶栏「说明书」下拉菜单：支持浏览器直读、单文件离线 HTML 下载与原生矢量 A4 PDF 下载。",
        ),
        _step_card(
            "步骤 4 / 4",
            "在「全景大屏」切换「备用」视角并开启 P10-P90 置信带",
            "<p>切回简体中文与深空青蓝主题，进入左侧<strong>「全景大屏」</strong>。在主图右上角点击<strong><code>备用</code></strong>视角并保持<strong><code>P10-90</code></strong>开启，画面立刻同图绘制建议储能旋转备用裕度（<code>storage_reserve_kw</code>）、净负荷、新能源预测与 <code>P10–P90</code> 半透明不确定性区间，为值班员提前安排储能充放电提供直观依据。</p>",
            "tut_8_4_screen_reserve_p1090.png",
            "图 6-31",
            "全景大屏「备用」视角 + P10-P90 置信带：每 15 分钟储能备用需求与三库调度流水一屏全览。",
        ),
    ])

    tut9_steps = "".join([
        _step_card(
            "步骤 1 / 3",
            "在「模型训练」选择梯度提升树 (GBDT) 查看 27 维跨季模型与覆盖率",
            "<p>进入<strong>「模型训练」</strong>，选中目标点位（如 <code>P001</code>），在策略下拉选择<strong><code>梯度提升树 (GBDT)</code></strong>与 <code>30 天</code>训练窗；顶部状态条同步展示当前自动滚动配置（如 <code>每 24h · 防退化</code>），下方台账明确标示每个模型的算法、南极季相（极昼/极夜/过渡季）、MAE 与<strong><code>80%覆盖</code></strong>指标，并可随时点<strong><code>↻ 一键滚动更新</code></strong>。</p>",
            "tut_9_1_train_gbdt.png",
            "图 6-32",
            "模型训练页 GBDT 策略与 80% 覆盖率台账：支持一键离线训练落盘或触发单点防退化滚动重训。",
        ),
        _step_card(
            "步骤 2 / 3",
            "在「数据仓与设置」配置定时自动滚动周期、训练窗与防退化守卫",
            "<p>进入<strong>「数据仓与设置」</strong>，在顶部策略卡设置<strong>自动滚动更新 = 启用</strong>、滚动更新周期（<code>每 24 小时 / 3 天 / 7 天</code>）、滚动训练窗口（<code>14 / 30 / 90 天</code>）与<strong>防退化守卫 = 开启（劣化自动保旧）</strong>后点击<strong><code>保存配置</code></strong>。右上角可直接点<strong><code>↻ 立即全站滚动</code></strong>或点<strong><code>滚动审计 →</code></strong>直达审计台账。</p>",
            "tut_9_2_settings_rolling.png",
            "图 6-33",
            "数据仓与设置页自动滚动策略配置：集中管理跨季滚动更新周期、防退化守卫、NWP 定权概况与三库条数。",
        ),
        _step_card(
            "步骤 3 / 3",
            "进入「运行日志 → 滚动修正」核查防退化守卫审计结论",
            "<p>进入<strong>「运行日志」</strong>并点击<strong><code>滚动修正</code></strong>页签，可逐条追溯全站每次自动或手动滚动重训的算法策略、南极季相、样本量以及<strong>守卫结果</strong>：绿色<strong><code>已切新版</code></strong>表示新模型精度更优已自动上线，琥珀色<strong><code>防退化保旧</code></strong>（如 <code>0.001→0.002</code>）表示新版本误差劣化已被守卫自动拦截，确保线上模型绝不倒退。</p>",
            "tut_9_3_logs_rolling_audit.png",
            "图 6-34",
            "运行日志 · 滚动修正审计台账：清晰对比重训前后 MAE 变化，绿色切新与琥珀色防退化保旧一目了然。",
        ),
    ])

    return f"""<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>南极考察站高比例新能源预测平台 · 软件说明书</title>
  <style>
    :root {{
      --ink: #0f172a;
      --ink-2: #334155;
      --ink-3: #64748b;
      --bg: #f8fafc;
      --paper: #ffffff;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --accent: #0284c7;
      --accent-dark: #0369a1;
      --accent-soft: #e0f2fe;
      --ok: #0f766e;
      --ok-soft: #ccfbf1;
      --warn: #b45309;
      --warn-soft: #fef3c7;
      --code-bg: #0f172a;
      --code-ink: #e2e8f0;
      --font-sans: "Inter", "PingFang SC", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      --font-mono: "JetBrains Mono", "Cascadia Code", Consolas, ui-monospace, monospace;
    }}
    * {{ box-sizing: border-box; }}
    html {{ scroll-behavior: smooth; }}
    body {{
      margin: 0;
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.75;
      color: var(--ink);
      background: var(--bg);
    }}

    .doc-topbar {{
      position: sticky;
      top: 0;
      z-index: 50;
      height: 52px;
      background: rgba(15, 23, 42, 0.96);
      backdrop-filter: blur(10px);
      color: #f8fafc;
      border-bottom: 1px solid rgba(148, 163, 184, 0.25);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 24px;
    }}
    .doc-topbar-brand {{
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 14px;
    }}
    .doc-topbar-badge {{
      display: inline-grid;
      place-items: center;
      width: 24px;
      height: 24px;
      border-radius: 6px;
      background: linear-gradient(135deg, #0ea5e9, #0284c7);
      color: #fff;
      font-family: var(--font-mono);
      font-size: 13px;
    }}
    .doc-topbar-actions {{ display: flex; align-items: center; gap: 8px; }}
    .doc-btn {{
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 30px;
      padding: 0 12px;
      border-radius: 6px;
      border: 1px solid rgba(148, 163, 184, 0.35);
      background: rgba(30, 41, 59, 0.85);
      color: #f1f5f9;
      text-decoration: none;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: background 140ms ease, border-color 140ms ease;
    }}
    .doc-btn:hover {{ background: #1e293b; border-color: #38bdf8; color: #fff; }}
    .doc-btn.primary {{ background: #0284c7; border-color: #0ea5e9; color: #fff; }}
    .doc-btn.primary:hover {{ background: #0369a1; }}
    .doc-btn.ok {{ background: #0f766e; border-color: #14b8a6; color: #fff; }}
    .doc-btn.ok:hover {{ background: #115e59; }}

    .doc-layout {{
      max-width: 1180px;
      margin: 0 auto;
      display: grid;
      grid-template-columns: 246px 210mm;
      justify-content: center;
      gap: 22px;
      padding: 22px 18px 40px;
      align-items: start;
    }}
    .doc-toc {{
      position: sticky;
      top: 70px;
      max-height: calc(100vh - 92px);
      overflow-y: auto;
      background: var(--paper);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 12px;
      box-shadow: 0 2px 10px rgba(15, 23, 42, 0.05);
    }}
    .doc-toc h3 {{
      margin: 0 0 8px;
      font-size: 12px;
      letter-spacing: 0.06em;
      color: var(--ink-3);
      padding-bottom: 7px;
      border-bottom: 1px solid var(--border);
    }}
    .doc-toc ul {{ list-style: none; margin: 0; padding: 0; }}
    .doc-toc li {{ margin: 1.5px 0; }}
    .doc-toc a {{
      display: block;
      padding: 3.5px 7px;
      border-radius: 5px;
      color: var(--ink-2);
      text-decoration: none;
      font-size: 12px;
      line-height: 1.42;
      transition: background 120ms ease, color 120ms ease;
    }}
    .doc-toc a:hover {{ background: var(--accent-soft); color: var(--accent-dark); }}
    .doc-toc .toc-sub {{ padding-left: 12px; }}
    .doc-toc .toc-sub a {{ font-size: 11.5px; color: var(--ink-3); padding: 2px 7px; }}

    /* 标准 A4 纸张版面（210mm 宽，屏幕端所见即所得，与实际打印保持 1:1 比例一致） */
    .doc-paper {{
      width: 210mm;
      max-width: 210mm;
      min-height: 297mm;
      background: var(--paper);
      border: 1px solid #cbd5e1;
      border-radius: 4px;
      padding: 16mm 15mm 18mm 18mm;
      box-shadow: 0 6px 26px rgba(15, 23, 42, 0.10);
      min-width: 0;
      overflow-x: hidden;
      font-size: 13px;
      line-height: 1.62;
    }}

    /* A4 独立整页封面 */
    .doc-cover {{
      min-height: 248mm;
      padding: 26mm 18mm 20mm;
      border-radius: 8px;
      background: linear-gradient(150deg, #0f172a 0%, #164e63 58%, #0369a1 100%);
      color: #f8fafc;
      margin-bottom: 14mm;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      break-after: page;
      page-break-after: always;
    }}
    .doc-cover-kicker {{
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 11px;
      letter-spacing: 0.08em;
      padding: 4px 11px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.22);
      border: 1px solid rgba(56, 189, 248, 0.45);
      color: #bae6fd;
      margin-bottom: 16px;
    }}
    .doc-cover h1 {{
      margin: 0 0 14px;
      font-size: 27px;
      line-height: 1.3;
      color: #ffffff;
    }}
    .doc-cover-sub {{
      margin: 0 0 24px;
      font-size: 13.5px;
      line-height: 1.75;
      color: #cbd5e1;
      max-width: 100%;
    }}
    .doc-cover-divider {{
      height: 1px;
      background: rgba(148, 163, 184, 0.35);
      margin: 18px 0 20px;
    }}
    .doc-meta-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 10px;
    }}
    .doc-meta-card {{
      background: rgba(15, 23, 42, 0.46);
      border: 1px solid rgba(148, 163, 184, 0.30);
      border-radius: 7px;
      padding: 10px 13px;
    }}
    .doc-meta-card span {{ display: block; font-size: 11px; color: #94a3b8; }}
    .doc-meta-card strong {{ display: block; margin-top: 3px; font-size: 13px; color: #f8fafc; font-family: var(--font-mono); }}
    .doc-cover-foot {{
      margin-top: 26px;
      padding-top: 12px;
      border-top: 1px solid rgba(148, 163, 184, 0.28);
      font-size: 11.5px;
      color: #bae6fd;
      display: flex;
      justify-content: space-between;
      gap: 12px;
    }}

    /* A4 纸质印刷目录页（屏幕与 PDF 均可清晰查阅，装订翻开即目录） */
    .print-toc-page {{
      padding: 4mm 0 8mm;
      margin-bottom: 10mm;
      border-bottom: 1px dashed var(--border-strong);
      break-after: page;
      page-break-after: always;
    }}
    .print-toc-title {{
      margin: 0 0 12px;
      padding: 0 0 8px;
      border-bottom: 2px solid var(--accent);
      font-size: 18px;
      color: var(--ink);
      display: flex;
      justify-content: space-between;
      align-items: baseline;
    }}
    .print-toc-title span {{
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--ink-3);
      font-weight: 500;
    }}
    .print-toc-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 18px;
    }}
    .ptoc-group {{
      padding: 6px 8px;
      border-radius: 6px;
      background: #f8fafc;
      border: 1px solid var(--border);
      break-inside: avoid;
    }}
    .ptoc-ch {{
      display: block;
      font-weight: 700;
      font-size: 12.5px;
      color: var(--ink);
      text-decoration: none;
      margin-bottom: 3px;
    }}
    .ptoc-ch:hover {{ color: var(--accent-dark); }}
    .ptoc-subs {{
      list-style: none;
      margin: 0;
      padding: 0 0 0 10px;
    }}
    .ptoc-subs li {{ margin: 1.5px 0; }}
    .ptoc-subs a {{
      font-size: 11.5px;
      color: var(--ink-3);
      text-decoration: none;
    }}
    .ptoc-subs a:hover {{ color: var(--accent-dark); }}

    h2 {{
      margin: 38px 0 14px;
      padding: 8px 0 8px 14px;
      border-left: 4px solid var(--accent);
      border-bottom: 1px solid var(--border);
      font-size: 20px;
      color: var(--ink);
      line-height: 1.3;
      scroll-margin-top: 72px;
    }}
    h3 {{
      margin: 24px 0 10px;
      font-size: 16px;
      color: var(--accent-dark);
      line-height: 1.35;
      scroll-margin-top: 72px;
    }}
    h4 {{ margin: 16px 0 6px; font-size: 14.5px; color: var(--ink); }}
    p {{ margin: 0 0 10px; color: var(--ink-2); }}
    ul, ol {{ margin: 0 0 12px; padding-left: 22px; color: var(--ink-2); }}
    li {{ margin: 4px 0; }}
    code {{
      font-family: var(--font-mono);
      font-size: 12.2px;
      padding: 1.5px 5px;
      border-radius: 4px;
      background: #f1f5f9;
      color: #0f172a;
      border: 1px solid #e2e8f0;
    }}
    pre {{
      margin: 10px 0 12px;
      padding: 12px 16px;
      border-radius: 8px;
      background: var(--code-bg);
      color: var(--code-ink);
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 12px;
      line-height: 1.55;
      border: 1px solid #1e293b;
    }}
    pre code {{ background: transparent; color: inherit; border: 0; padding: 0; font-size: inherit; }}

    .callout {{
      margin: 12px 0 16px;
      padding: 11px 15px;
      border-radius: 8px;
      border-left: 4px solid var(--accent);
      background: #f0f9ff;
      color: var(--ink-2);
      font-size: 13.5px;
    }}
    .callout.ok {{ border-left-color: var(--ok); background: #f0fdfa; }}
    .callout.warn {{ border-left-color: var(--warn); background: #fffbeb; }}
    .callout strong {{ color: var(--ink); }}

    .feature-grid {{
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 12px;
      margin: 12px 0 18px;
    }}
    .feature-card {{
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 12px 14px;
      background: #fafcff;
      break-inside: avoid;
    }}
    .feature-card h4 {{ margin: 0 0 5px; font-size: 14px; color: var(--accent-dark); }}
    .feature-card p {{ margin: 0; font-size: 13px; line-height: 1.6; }}

    /* 示例教学区块 & 一步一图卡片 */
    .tutorial-section {{
      margin: 22px 0 30px;
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      overflow: hidden;
      background: #fff;
      width: 100%;
      max-width: 100%;
      min-width: 0;
    }}
    .tutorial-head {{
      background: linear-gradient(90deg, #0f172a, #1e3a5f);
      color: #f8fafc;
      padding: 12px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }}
    .tutorial-head h3 {{
      margin: 0;
      font-size: 15.5px;
      color: #ffffff;
    }}
    .tutorial-tag {{
      font-family: var(--font-mono);
      font-size: 11px;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(56, 189, 248, 0.25);
      border: 1px solid rgba(125, 211, 252, 0.45);
      color: #e0f2fe;
      font-weight: 600;
      white-space: nowrap;
    }}
    .tutorial-intro {{
      padding: 12px 18px 8px;
      background: #f8fafc;
      border-bottom: 1px solid var(--border);
      font-size: 13.5px;
      color: var(--ink-2);
    }}
    .tutorial-steps-wrap {{
      padding: 14px 18px 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      width: 100%;
      max-width: 100%;
      min-width: 0;
    }}
    .step-card {{
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 12px 14px 10px;
      background: #ffffff;
      break-inside: avoid;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow: hidden;
    }}
    .step-head {{
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 6px;
    }}
    .step-num {{
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 700;
      padding: 2px 9px;
      border-radius: 999px;
      background: var(--accent);
      color: #fff;
      white-space: nowrap;
    }}
    .step-title {{
      font-size: 14.5px;
      font-weight: 700;
      color: var(--ink);
    }}
    .step-desc p {{ margin: 0 0 8px; font-size: 13.5px; }}
    .step-fig {{ margin: 8px 0 2px !important; padding: 8px !important; }}
    .tutorial-result {{
      margin: 0 18px 16px;
      padding: 10px 14px;
      border-radius: 8px;
      background: #f0fdfa;
      border: 1px solid #99f6e4;
      font-size: 13px;
      color: #115e59;
      break-inside: avoid;
    }}

    table {{
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0 13px;
      font-size: 12px;
      table-layout: auto;
    }}
    thead {{ display: table-header-group; }}
    tr {{ break-inside: avoid; page-break-inside: avoid; }}
    th, td {{
      border: 1px solid var(--border);
      padding: 5.5px 8px;
      text-align: left;
      vertical-align: middle;
      word-break: break-word;
    }}
    th {{ background: #f1f5f9; color: var(--ink); font-weight: 700; }}
    tbody tr:nth-child(even) {{ background: #fafcff; }}
    td.mono, th.mono {{ font-family: var(--font-mono); font-size: 11.2px; }}

    .arch-wrap {{
      margin: 10px 0 14px;
      padding: 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #fff;
      break-inside: avoid;
      width: 100%;
      max-width: 100%;
      overflow: hidden;
    }}
    .arch-svg {{ width: 100%; max-width: 100%; height: auto; display: block; }}
    .shot-fig {{
      margin: 9px 0 13px;
      padding: 7px;
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      background: #f8fafc;
      break-inside: avoid;
      page-break-inside: avoid;
      width: 100%;
      max-width: 100%;
      min-width: 0;
      overflow: hidden;
      box-sizing: border-box;
    }}
    .shot-fig img {{
      width: 100%;
      max-width: 100%;
      max-height: 92mm;
      height: auto;
      object-fit: contain;
      margin: 0 auto;
      display: block;
      box-sizing: border-box;
      border-radius: 4px;
      border: 1px solid #cbd5e1;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.10);
    }}
    .shot-fig figcaption {{
      margin-top: 5px;
      font-size: 11.5px;
      color: var(--ink-2);
      line-height: 1.45;
      padding: 0 2px;
    }}
    .shot-fig figcaption strong {{ color: var(--accent-dark); margin-right: 4px; }}

    .badge {{
      display: inline-block;
      padding: 1px 7px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 600;
      background: var(--accent-soft);
      color: var(--accent-dark);
      vertical-align: middle;
    }}
    .badge.ok {{ background: var(--ok-soft); color: var(--ok); }}
    .badge.warn {{ background: var(--warn-soft); color: var(--warn); }}

    .doc-footer {{
      margin-top: 28px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
      font-size: 11.5px;
      color: var(--ink-3);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }}

    @media (max-width: 1120px) {{
      .doc-layout {{ grid-template-columns: 1fr; padding: 12px; }}
      .doc-toc {{ position: static; max-height: none; }}
      .doc-paper {{ width: 100%; padding: 20px 16px; }}
      .doc-meta-grid, .feature-grid, .print-toc-grid {{ grid-template-columns: 1fr; }}
    }}

    /* ISO 216 标准 A4 (210mm × 297mm) 印刷与 PDF 导出样式 */
    @media print {{
      @page {{
        size: 210mm 297mm;
        margin: 18mm 15mm 18mm 18mm;
        @top-left {{
          content: "南极考察站高比例新能源预测平台 · 软件说明书";
          font-family: "PingFang SC", "Microsoft YaHei", sans-serif;
          font-size: 8.5pt;
          color: #64748b;
          border-bottom: 0.5pt solid #cbd5e1;
          padding-bottom: 3mm;
          margin-bottom: 4mm;
        }}
        @top-right {{
          content: "v3.8 · A4 标准印刷版";
          font-family: "Consolas", "Microsoft YaHei", monospace;
          font-size: 8.5pt;
          color: #64748b;
          border-bottom: 0.5pt solid #cbd5e1;
          padding-bottom: 3mm;
          margin-bottom: 4mm;
        }}
        @bottom-left {{
          content: "FORECAST · 南极秦岭站微电网";
          font-family: "Consolas", "Microsoft YaHei", monospace;
          font-size: 8.5pt;
          color: #64748b;
          border-top: 0.5pt solid #cbd5e1;
          padding-top: 2.5mm;
        }}
        @bottom-right {{
          content: "第 " counter(page) " 页 / 共 " counter(pages) " 页";
          font-family: "PingFang SC", "Microsoft YaHei", sans-serif;
          font-size: 8.5pt;
          color: #475569;
          border-top: 0.5pt solid #cbd5e1;
          padding-top: 2.5mm;
        }}
      }}
      @page :first {{
        margin: 14mm 14mm 14mm 14mm;
        @top-left {{ content: none; border: 0; }}
        @top-right {{ content: none; border: 0; }}
        @bottom-left {{ content: none; border: 0; }}
        @bottom-right {{ content: none; border: 0; }}
      }}
      body {{ background: #fff; font-size: 9.8pt; line-height: 1.52; }}
      .doc-topbar, .doc-toc {{ display: none !important; }}
      .doc-layout {{ display: block; max-width: none; padding: 0; margin: 0; }}
      .doc-paper {{
        width: 100%;
        max-width: 100%;
        min-height: 0;
        border: 0;
        box-shadow: none;
        padding: 0;
        border-radius: 0;
        font-size: 9.8pt;
        line-height: 1.52;
      }}
      .doc-cover {{
        min-height: 264mm;
        margin: 0;
        padding: 28mm 18mm 20mm;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
        break-after: page;
        page-break-after: always;
      }}
      .print-toc-page {{
        border-bottom: 0;
        margin-bottom: 0;
        padding: 0;
        break-after: page;
        page-break-after: always;
      }}
      .tutorial-head, .step-num, pre, .callout, .tutorial-result, .badge {{
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }}
      h2 {{ page-break-after: avoid; break-after: avoid; margin: 16px 0 9px; font-size: 13.5pt; }}
      h3 {{ page-break-after: avoid; break-after: avoid; margin: 12px 0 6px; font-size: 11pt; }}
      .step-card {{ padding: 8px 10px 7px; width: 100%; max-width: 100%; min-width: 0; }}
      .tutorial-steps-wrap {{ gap: 10px; padding: 10px 12px; width: 100%; max-width: 100%; }}
      .shot-fig {{ margin: 6px 0 9px; padding: 5px; width: 100%; max-width: 100%; overflow: hidden; }}
      .shot-fig img {{ width: 100%; max-width: 100%; height: auto; max-height: 80mm; object-fit: contain; box-shadow: none; }}
      .shot-fig, .arch-wrap, .step-card, .feature-card, .callout, .tutorial-result, pre {{
        break-inside: avoid;
        page-break-inside: avoid;
        max-width: 100%;
      }}
      .tutorial-section {{ break-inside: auto; margin: 14px 0 18px; width: 100%; max-width: 100%; }}
      table {{ font-size: 8.6pt; margin: 6px 0 10px; width: 100%; max-width: 100%; table-layout: auto; }}
      th, td {{ padding: 4px 6px; overflow-wrap: anywhere; }}
      pre {{ white-space: pre-wrap; word-break: break-all; font-size: 8.2pt; padding: 8px 10px; }}
      a {{ color: var(--ink); text-decoration: none; }}
    }}
  </style>
</head>
<body>
  <header class="doc-topbar">
    <div class="doc-topbar-brand">
      <span class="doc-topbar-badge">F</span>
      <span>南极考察站高比例新能源预测平台 · 软件说明书（A4 打印版）</span>
    </div>
    <div class="doc-topbar-actions">
      <a class="doc-btn" href="/screen">← 返回预测平台</a>
      <a class="doc-btn primary" href="/api/manual/download?format=html" download>↓ 下载 HTML (A4)</a>
      <a class="doc-btn ok" href="/api/manual/download?format=pdf" download>↓ 下载 PDF (A4)</a>
      <button type="button" class="doc-btn" onclick="window.print()">打印 A4</button>
    </div>
  </header>

  <div class="doc-layout">
    <aside class="doc-toc" aria-label="说明书目录">
      <h3>目录导航</h3>
      <ul>
        <li><a href="#ch1">1. 项目背景、设计目的与产品特征</a>
          <ul class="toc-sub">
            <li><a href="#sec1-1">1.1 项目背景</a></li>
            <li><a href="#sec1-2">1.2 设计目的</a></li>
            <li><a href="#sec1-3">1.3 产品特征</a></li>
          </ul>
        </li>
        <li><a href="#ch2">2. 系统怎么搭的、数据怎么流</a></li>
        <li><a href="#ch3">3. 预测是怎么算出来的</a>
          <ul class="toc-sub">
            <li><a href="#sec3-1">3.1 模型看哪些信息（24 维特征）</a></li>
            <li><a href="#sec3-2">3.2 5 套算法（含 GBDT）与概率区间</a></li>
            <li><a href="#sec3-3">3.3 气象防偷看与微气象校准</a></li>
            <li><a href="#sec3-4">3.4 五个天气源怎么比武定权</a></li>
            <li><a href="#sec3-5">3.5 发电和负荷必须守的硬规矩</a></li>
          </ul>
        </li>
        <li><a href="#ch4">4. 周前、日前、日内怎么排班</a></li>
        <li><a href="#ch5">5. 网页每个页面怎么用（图解）</a>
          <ul class="toc-sub">
            <li><a href="#sec5-0">5.0 顶栏与侧边栏通用操作</a></li>
            <li><a href="#sec5-1">5.1 全景大屏 (/screen)</a></li>
            <li><a href="#sec5-2">5.2 预测总览 (/home)</a></li>
            <li><a href="#sec5-3">5.3 点位定义 (/points)</a></li>
            <li><a href="#sec5-4">5.4 模型训练 (/training)</a></li>
            <li><a href="#sec5-5">5.5 算法启动 (/launch)</a></li>
            <li><a href="#sec5-6">5.6 预测监视 (/realtime-monitor)</a></li>
            <li><a href="#sec5-7">5.7 周期统计 (/stats)</a></li>
            <li><a href="#sec5-8">5.8 精度评价 (/evaluation)</a></li>
            <li><a href="#sec5-9">5.9 数据仓与设置 (/settings)</a></li>
            <li><a href="#sec5-10">5.10 运行日志 (/logs)</a></li>
            <li><a href="#sec5-11">5.11 AI 调度助手弹窗 (DeepSeek)</a></li>
          </ul>
        </li>
        <li><a href="#ch6">6. 手把手实战示例教学（一步一图）</a>
          <ul class="toc-sub">
            <li><a href="#tut1">示例 1：新建点位、同步装机与录数</a></li>
            <li><a href="#tut2">示例 2：多源 NWP 赛马与自动定权</a></li>
            <li><a href="#tut3">示例 3：微气象校准开关效果对比</a></li>
            <li><a href="#tut4">示例 4：混合站分域独立训练</a></li>
            <li><a href="#tut5">示例 5：三尺度启动与四线收敛监视</a></li>
            <li><a href="#tut6">示例 6：调权发布集成与日志/API 追溯</a></li>
            <li><a href="#tut7">示例 7：AI 控制台全流程实战（6 步 6 图）</a></li>
            <li><a href="#tut8">示例 8：主题/三语/时钟/说明书与备用曲线</a></li>
            <li><a href="#tut9">示例 9：GBDT 训练与防退化滚动审计</a></li>
          </ul>
        </li>
        <li><a href="#ch7">7. 怎么判断预测准不准（指标说明）</a></li>
        <li><a href="#ch8">8. 三个数据库与 RTDB 怎么对接</a></li>
        <li><a href="#ch9">9. REST API 与官方 MCP 接口速查</a></li>
        <li><a href="#ch10">10. 启动部署、测试与故障排查</a></li>
        <li><a href="#ch11">11. 项目总结</a></li>
      </ul>
    </aside>

    <main class="doc-paper">
      <section class="doc-cover">
        <div>
          <span class="doc-cover-kicker">FORECAST · A4 标准印刷版 (210 × 297 mm)</span>
          <h1>南极考察站高比例新能源预测平台<br>软件使用与技术说明书</h1>
          <p class="doc-cover-sub">
            面向南极秦岭站（罗斯海恩克斯堡岛 74°56'S, 163°42'E）孤网微电网的一线值班员、调度员与运维开发人员：讲清项目背景、算法规矩、每个页面怎么用，以及 9 套一步一图的全操作实战教学（54 幅实景操作截图，每项操作均有图可查），打开网页即可直读，也可直接按 A4 纸双面装订打印。
          </p>
          <div class="doc-cover-divider"></div>
          <div class="doc-meta-grid">
            <div class="doc-meta-card"><span>软件版本</span><strong>v3.8 (Schema v9)</strong></div>
            <div class="doc-meta-card"><span>标准版式</span><strong>ISO A4 纵向 (210×297mm)</strong></div>
            <div class="doc-meta-card"><span>时间分辨率</span><strong>15 分钟 (96 点/天)</strong></div>
            <div class="doc-meta-card"><span>高清图解</span><strong>54 幅实景操作截图</strong></div>
            <div class="doc-meta-card"><span>数据库架构</span><strong>SQLite3 三库 + AI分库</strong></div>
            <div class="doc-meta-card"><span>编制日期</span><strong>{today_str}</strong></div>
          </div>
        </div>
        <div class="doc-cover-foot">
          <span>适用对象：微网值班运行 · 调度分析 · 平台维护</span>
          <span>在线入口：/docs/manual · 下载：HTML / PDF</span>
        </div>
      </section>

      <!-- A4 独立纸质目录页（装订后第 2 页即目录） -->
      <section class="print-toc-page" aria-label="印刷版目录">
        <h2 class="print-toc-title" style="border-left:0;padding-left:0;margin-top:0">目 录<span>TABLE OF CONTENTS · A4 PRINT EDITION</span></h2>
        <div class="print-toc-grid">
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch1">第 1 章 项目背景、设计目的与产品特征</a>
            <ul class="ptoc-subs">
              <li><a href="#sec1-1">1.1 项目背景</a></li>
              <li><a href="#sec1-2">1.2 设计目的</a></li>
              <li><a href="#sec1-3">1.3 产品特征（6 大核心特点）</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch2">第 2 章 系统怎么搭的、数据怎么流</a>
            <ul class="ptoc-subs">
              <li><a href="#ch2">系统总体架构图与四步数据流向</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch3">第 3 章 预测是怎么算出来的</a>
            <ul class="ptoc-subs">
              <li><a href="#sec3-1">3.1 24 维极地特征详解</a></li>
              <li><a href="#sec3-2">3.2 5 套算法（含 GBDT）、概率区间与自动滚动更新</a></li>
              <li><a href="#sec3-3">3.3 气象防偷看与微气象校准开关</a></li>
              <li><a href="#sec3-4">3.4 五个天气源比武定权与脏数熔断</a></li>
              <li><a href="#sec3-5">3.5 发电和负荷的 5 条物理硬规矩</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch4">第 4 章 周前、日前、日内怎么排班</a>
            <ul class="ptoc-subs">
              <li><a href="#ch4">三尺度步长、默认定时计划与 48h 实时锚点</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch5">第 5 章 网页每个页面怎么用（全模块图解）</a>
            <ul class="ptoc-subs">
              <li><a href="#sec5-0">5.0 顶栏与侧边栏通用操作</a></li>
              <li><a href="#sec5-1">5.1 全景大屏 · 5.2 预测总览</a></li>
              <li><a href="#sec5-3">5.3 点位定义（地图 / NWP 赛马 / 设备与 SAMP）</a></li>
              <li><a href="#sec5-4">5.4 模型训练 · 5.5 算法启动</a></li>
              <li><a href="#sec5-6">5.6 预测监视 · 5.7 周期统计 · 5.8 精度评价</a></li>
              <li><a href="#sec5-9">5.9 数据仓与设置 · 5.10 运行日志 · 5.11 AI 助手</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch6">第 6 章 手把手实战示例教学（一步一图）</a>
            <ul class="ptoc-subs">
              <li><a href="#tut1">示例 1：新建点位、同步装机与补录实测（4 步 4 图）</a></li>
              <li><a href="#tut2">示例 2：多源 NWP 赛马与自动定权（4 步 4 图）</a></li>
              <li><a href="#tut3">示例 3：微气象校准开关效果对比（3 步 3 图）</a></li>
              <li><a href="#tut4">示例 4：混合站 P001 分域独立训练（3 步 3 图）</a></li>
              <li><a href="#tut5">示例 5：三尺度启动与四线收敛监视（3 步 3 图）</a></li>
              <li><a href="#tut6">示例 6：调权发布集成、日志追溯与 API 对接（4 步 4 图）</a></li>
              <li><a href="#tut7">示例 7：AI 调度控制台全流程实战（6 步 6 图）</a></li>
              <li><a href="#tut8">示例 8：多主题/三语/时钟/说明书与备用曲线（4 步 4 图）</a></li>
              <li><a href="#tut9">示例 9：GBDT 跨季训练、自动滚动与防退化审计（3 步 3 图）</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch7">第 7 章 怎么判断预测准不准（指标说明）</a>
            <ul class="ptoc-subs">
              <li><a href="#ch7">MAE / RMSE / BIAS / nMAE / R² / 合格率容差</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch8">第 8 章 三个数据库与 RTDB 怎么对接</a>
            <ul class="ptoc-subs">
              <li><a href="#ch8">renewgen.db / load.db / weather.db 分仓与权重 JSON</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch9">第 9 章 REST API 与官方 MCP 协议接入</a>
            <ul class="ptoc-subs">
              <li><a href="#sec9-1">9.1 REST API 接口速查</a></li>
              <li><a href="#sec9-2">9.2 官方 MCP 接入（Streamable HTTP 与安全分级）</a></li>
            </ul>
          </div>
          <div class="ptoc-group">
            <a class="ptoc-ch" href="#ch10">第 10 章 启动部署、测试与故障排查 &amp; 第 11 章 总结</a>
            <ul class="ptoc-subs">
              <li><a href="#ch10">10.1 常用启停与构建命令 · 10.2 常见毛病速查</a></li>
              <li><a href="#ch11">11. 项目总结（落地成果、数据前提与演进建议）</a></li>
            </ul>
          </div>
        </div>
      </section>

      <!-- ==================== 第 1 章 ==================== -->
      <h2 id="ch1">1. 项目背景、设计目的与产品特征</h2>

      <h3 id="sec1-1">1.1 项目背景</h3>
      <p>
        中国南极秦岭站建在罗斯海恩克斯堡岛（74°56'S, 163°42'E），四周全是冰海和裸岩，没有外部大电网可以依托，是一座完完全全自己发、自己用的孤立微电网。站上运一吨柴油成本极高，还会带来碳排放和环保压力，因此规划了高比例的风电、光伏配合储能和柴油机备用。
      </p>
      <p>
        但极地跑高比例新能源，比内陆电站难得多：
      </p>
      <ul>
        <li><strong>天气脾气大：</strong>这里动辄零下二三十度，恩克斯堡岛北坡常年有突发性下降风，风速几小时内可以从 3 m/s 飙到 20 m/s 以上；太阳半年极昼、半年极夜，光伏出力季节落差极大。</li>
        <li><strong>用电跟着冷暖走：</strong>考察站不是普通小区，供暖锅炉、海水淡化和科研设备是大头。寒潮和大风一来，屋里散热量猛增，负荷跟着往上窜，正好撞上天气剧变。</li>
        <li><strong>历史数据不干净：</strong>微网孤网运行时经常主动限风限光，如果直接拿被限电拉低的历史功率去训练模型，算出来的预测值也会跟着偏低；另外各家公开气象预报在南极高纬地区各有偏差，靠人肉猜哪家准根本不靠谱。</li>
        <li><strong>靠人盯屏算不过来：</strong>如果提前不知道未来 4 小时、明天 24 小时和下周 7 天大概能发多少风光、要用多少电，调度员就很难提前决定储能该充还是该放、柴油机要不要热备用，结果要么白白弃风弃光，要么突发供电缺口。</li>
      </ul>

      <h3 id="sec1-2">1.2 设计目的</h3>
      <p>
        做这套软件的目的很实在——<strong>把“未来一段时间能发多少电、要用多少电、刮多大风、有多冷”提前算准，并直接送给微网调度系统用</strong>，具体要解决 5 件具体的事：
      </p>
      <ol>
        <li><strong>管好三类预测，各干各的不打架：</strong>把<strong>气象预测</strong>（风速、气温、太阳辐射）、<strong>新能源预测</strong>（光伏、风电）和<strong>负荷预测</strong>（全站、分区、单台大负荷）分清边界，先算准天气，再拿天气算发电和用电。</li>
        <li><strong>覆盖三个常用调度时间尺度：</strong>
          <strong>周前（7 天，672 点）</strong>拿来排检修和周计划；
          <strong>日前（24 小时，96 点）</strong>拿来做次日发用电与储能计划；
          <strong>日内超短期（4 小时，16 点）</strong>每 15 分钟滚一次，紧跟眼前的阵风和云层变化。</li>
        <li><strong>解决“天气源太多不知信谁”和“本地气象站怎么用”：</strong>同时接 5 路公开 NWP，让它们拿历史实测公开比武、自动定权重；现场有测风塔/自动气象站时可以打开本地微气象校准来纠偏，传感器坏了也能一键关掉切回纯公开天气。</li>
        <li><strong>让模型守住物理常识：</strong>半夜没太阳时，光伏不能算出零点几千瓦的“鬼电”；额定 65 kW 的供暖主机，预测负荷绝不能飙到 80 kW；纯风电场绝不能算出负荷写进负荷库。</li>
        <li><strong>打开浏览器就能干完所有活：</strong>从新建点位、勾设备同步装机、补录历史数据、训练切模型、定时自动跑，到画图查误差、导 CSV、给 EMS 供数，全在一个轻量本地网页里完成，不依赖复杂云端组件。</li>
      </ol>

      <h3 id="sec1-3">1.3 产品特征</h3>
      <div class="feature-grid">
        <div class="feature-card">
          <h4>1. 三域硬隔离，数据绝不串库</h4>
          <p>气象入 <code>weather.db</code>、新能源入 <code>renewgen.db</code>、负荷入 <code>load.db</code>。纯风电、纯光伏、纯负荷点位只训、只算、只写自己该有的列；混合站 <code>P001</code> 在新能源域和负荷域各自维护独立生效模型，互不顶替。</p>
        </div>
        <div class="feature-card">
          <h4>2. 五路天气源按要素比武 + 脏数据熔断</h4>
          <p>同一套气象源，风速、气温、辐射分开按 <code>1/RMSE²</code> 算最优权重（谁哪项准就多听谁的）；只要有 3 个以上可用源，某个接口抽风传个离谱极值会被中位数算法自动踢出融合。</p>
        </div>
        <div class="feature-card">
          <h4>3. 本地微气象校准，想开就开、想关就关</h4>
          <p>支持全局默认、单站开关、单次训练/启动/评价临时覆写三层控制。实测在 <code>P008</code> 上开启校准后风速 MAE 从 <code>0.392</code> 降到 <code>0.095 m/s</code>；探头检修时一键关闭即可零风险切回纯 NWP。</p>
        </div>
        <div class="feature-card">
          <h4>4. 懂极地物理规律，跨季自适且给出风险边界</h4>
          <p>特征里直接塞进极地采暖温差、风寒热损、风速立方与极昼/极夜赤纬项；全 5 套算法（含 GBDT 梯度提升树）统一强制夜间零辐照光伏归零与容量硬顶；输出 <code>P10/P50/P90</code> 概率置信带及储能建议备用裕度；后台定时滚动更新带防退化守卫。</p>
        </div>
        <div class="feature-card">
          <h4>5. 离线单机可跑，直通 RTDB 实时库</h4>
          <p>纯 Python + SQLite3（WAL 模式），不需要装 MySQL、Redis 或前端编译环境；三库自带 RTDB Native 元数据目录，外部实时库程序可直接读写；每个训练好的模型都落盘成可读 JSON 文件，版本随时切换。</p>
        </div>
        <div class="feature-card">
          <h4>6. 高密度工控界面，曲线能拿鼠标直接拖</h4>
          <p>少废话、多图表，80% 以上屏幕留给曲线和数据表；支持 14 套深浅/科幻主题和中/英/俄三语；NWP 和 SAMP 历史曲线支持鼠标直接拖拽改点，改完与下方小时×分钟无框表格同步入库。</p>
        </div>
      </div>

      <!-- ==================== 第 2 章 ==================== -->
      <h2 id="ch2">2. 系统怎么搭的、数据怎么流</h2>
      <p>
        整套软件结构很清爽，分成三层：最上面是浏览器打开的 Web 操作台，中间是一个 Python 服务进程（既管网页接口，也管模型训练计算和后台定时排班），最下面是三个分工明确的 SQLite3 数据库外加存放模型权重的 <code>docs/models/</code> 文件夹。
      </p>
      <div class="arch-wrap">{ARCH_SVG}</div>
      <p><strong>数据在系统里是按下面 4 步流转的：</strong></p>
      <ol>
        <li><strong>进料：</strong>定时或手动点「拉取 NWP」把 5 家公开气象预报存进 <code>weather.db</code>；本地气象站和 SCADA/SAMP 采集到的历史实测分别落进三库对应的实测表。</li>
        <li><strong>先算天气：</strong>气象点位 <code>P008 / P009</code> 把 5 路天气按权重融成一条更稳的基准线，若开了微气象校准再叠加本地偏差修正，算出周前/日前/日内天气预报存进 <code>weather_forecasts</code>。</li>
        <li><strong>再算发电和用电：</strong>每个新能源和负荷点位都绑了一个气象点（<code>weather_point_id</code>）。开算时，系统自动去拿对应气象点最新的天气预报，套进当前生效的磁盘 JSON 模型，经过夜间光伏归零和容量封顶后，精准落进 <code>renewgen.db</code> 或 <code>load.db</code>。</li>
        <li><strong>事后对账与送调度：</strong>预测跑完会立刻尝试跟实测对账算分；等未来的真实数据进库后，点一下「刷新待评」就能补齐合格率。下游 EMS 调度系统通过 <code>/api/dispatch-input</code> 直接拿走 96 点（或 672/16 点）标准发用电计划。</li>
      </ol>

      <!-- ==================== 第 3 章 ==================== -->
      <h2 id="ch3">3. 预测是怎么算出来的（算法与硬规矩）</h2>

      <h3 id="sec3-1">3.1 模型看哪些信息（24 维极地特征）</h3>
      <p>
        预测每个 15 分钟点位时，底层模型会同时参考 24 个数值，既看天、也看表、还看刚过去的惯性：
      </p>
      <table>
        <thead><tr><th>类别</th><th>数量</th><th>具体算什么</th><th>通俗解释（为什么有用）</th></tr></thead>
        <tbody>
          <tr><td>基准截距</td><td class="mono">1</td><td>常数 <code>1.0</code></td><td>相当于底数</td></tr>
          <tr><td>三项气象</td><td class="mono">3</td><td>风速、气温、太阳辐射</td><td>风吹动风机、太阳照光伏、天冷要开暖气</td></tr>
          <tr><td>极地专用项</td><td class="mono">3</td><td>采暖温差 <code>max(0, 18-T)</code><br>风寒热损 <code>max(0, 10-T)·√v</code><br>风速立方 <code>min(v, 25)³/1000</code></td><td>南极刮大风+低温时屋里散热极快，采暖负荷涨得凶；风机出力近似跟风速三次方走</td></tr>
          <tr><td>时间周期</td><td class="mono">6</td><td>一天内小时/15分钟的 <code>sin/cos</code>、星期 <code>sin/cos</code></td><td>告诉模型现在是白天还是半夜、工作日还是周末</td></tr>
          <tr><td>历史记忆</td><td class="mono">5</td><td>15分钟前、30分钟前、1小时前、昨天此时、上周此时</td><td>刚过去一小时的惯性最强，昨天同刻和上周同刻最像作息规律</td></tr>
          <tr><td>近期波动</td><td class="mono">6</td><td>过去 1h / 4h / 24h 的均值与标准差</td><td>反映最近出力稳不稳（严格往前错一位，绝不偷看当前值）</td></tr>
        </tbody>
      </table>

      <h3 id="sec3-2">3.2 5 套算法（含 GBDT）、概率区间与自动滚动更新</h3>
      <p>没有哪一套算法能在所有点位、所有天气下都拿第一，所以软件内置了 5 套风格互补的算法（含 27 维极昼/极夜跨季特征的梯度提升树），外加多模型加权集成与共形分位置信带：</p>
      <table>
        <thead><tr><th>算法名称</th><th>代码标识</th><th>人话讲原理</th><th>什么时候用它最合适</th></tr></thead>
        <tbody>
          <tr><td><strong>混合特征岭回归</strong></td><td class="mono">hybrid_ridge</td><td>主力基础模型，把 24 维极地特征带 L2 正则化一起算，轻快稳定、抗干扰强。</td><td>绝大多数风电、光伏、负荷和气象点位都能直接当主力。</td></tr>
          <tr><td><strong>物理基线岭回归</strong></td><td class="mono">ridge_baseline</td><td>在主力模型算完后再做 3 点（45 分钟）平滑，把锯齿毛刺磨圆。</td><td>出日前、周前调度计划曲线时，曲线更平滑好执行。</td></tr>
          <tr><td><strong>周期相似日加权</strong></td><td class="mono">seasonal_persistence</td><td>65% 听“历史每天同一刻的平均值”，35% 听岭回归动态调整。</td><td>生活区、食堂、主机这类作息非常规律的负荷点效果极好。</td></tr>
          <tr><td><strong>气象分段非线性增强</strong></td><td class="mono">nonlinear_boost</td><td>在岭回归基础上按历史均值偏离做温和的<strong>零均值物理微调</strong>：风速低于切入自动压低、寒潮突发降温时多补 4h 热惯性采暖增量（严格限幅，不会把负荷白白抬高）。</td><td>风速大起大落、寒潮突然降温或阵风较强的场景。</td></tr>
          <tr><td><strong>梯度提升树 (GBDT)</strong></td><td class="mono">gbdt_tree</td><td>在 24 维特征基础上新增 <strong>3 维极昼/极夜太阳赤纬与晴空指数（共 27 维）</strong>，自动检测 LightGBM，无外置依赖时无缝运行内置纯 NumPy 梯度提升回归树，树结构明文 JSON 落盘免重训推理。</td><td>跨季节非线性规律强、风/光高阶耦合明显且积累了较充足历史样本的点位。</td></tr>
          <tr><td><strong>多模型加权平均集成</strong></td><td class="mono">weighted_ensemble</td><td>让上面 5 套模型在验证集上真刀真枪比一遍，谁归一化 RMSE 小就多给谁权重，合成一条最稳的线，并同步产出 <code>P10/P50/P90</code> 置信带。</td><td>精度评价完准备正式发给调度用时，优先发布它。</td></tr>
        </tbody>
      </table>
      <ul>
        <li><strong>概率分位区间（P10 / P50 / P90）与储能建议备用：</strong>基于验证期残差做有限样本共形校准，给每步预测套上严格保序（<code>P10 ≤ P50 ≤ P90</code>）、严守夜间光伏归零和装机上限的 80% 置信带；调度直出接口（<code>/api/dispatch-input</code>）同步算出每 15 分钟的建议储能旋转备用裕度 <code>storage_reserve_kw = (负荷 P90 - 负荷 P50) + (新能源 P50 - 新能源 P10)</code>，直接给 EMS 留足抗波动安全边界。</li>
        <li><strong>定时自动滚动更新 + 防退化守卫：</strong>后台排班线程按配置周期（每 24h / 3 天 / 7 天）和滚动窗口（14 / 30 / 90 天）自动重训激活模型，并标注极昼/极夜/过渡季季相。若开启「防退化守卫」，只有新模型验证 MAE 未劣于旧模型超 5%（或新样本增长 ≥ 96 点）才自动切新版，否则自动保留旧生效模型并在日志标为 <code>防退化保旧</code>。</li>
      </ul>

      <h3 id="sec3-3">3.3 气象防“偷看答案”与本地微气象可选校准</h3>
      <ul>
        <li><strong>防数据泄露：</strong>以前老版本训练气象模型时，把当前时刻的实测风速直接放进特征里去预测当前风速，结果验证误差虚假接近 0，一到真实预测就露馅。现在训练和验证严格禁用同刻实测，统一改用同期外生 NWP（或上一时刻滞后值），算出来的 MAE 和 R² 全是实打实的真本事。</li>
        <li><strong>本地微气象校准怎么控制：</strong>现场有本地气象站数据时，默认开启校准来修正 NWP 的局地偏差；如果不想用（或者测站检修数据异常），有三层开关随时管：<strong>单次覆写</strong>（训练/启动/评价页下拉） &gt; <strong>单站开关</strong>（点位定义气象摘要表一键切换） &gt; <strong>全局默认</strong>（数据仓与设置页）。</li>
        <li><strong>防止重复纠偏：</strong>如果当前加载的磁盘模型本身就已经学会了“原始 NWP → 本地实测”的偏差映射，推理时系统会自动喂原始 NWP，不会在外部再叠加一遍偏差修正。</li>
      </ul>

      <h3 id="sec3-4">3.4 五个天气源怎么比武定权与剔除坏数据</h3>
      <p>
        接入了 Open-Meteo、Visual Crossing、Solcast、Meteoblue、NOAA GFS 共 5 家天气源后，不用人去猜哪家好：
      </p>
      <ul>
        <li><strong>分要素打分定权：</strong>点一下「★ 自动定权」，系统分别把各家历史风速、气温、辐射和本地实测对账，按 <code>1 / (RMSE² + ε)</code> 算权重——比如 Solcast 辐射最准就让它主扛辐射，Open-Meteo 风速准就多听它算风速。如果暂时还没对齐到实测，自动按等权平均兜底。</li>
        <li><strong>单源抽风自动熔断：</strong>融合任意时刻数据时，只要可用信源 ≥ 3 路，系统会算中位数和偏离度（MAD），哪家突然报出一个离群脏值（偏离超过风速 1.5 m/s、气温 2°C 或辐射 60 W/m² 门限），该时刻直接踢掉它，避免一颗老鼠屎坏一锅汤。</li>
      </ul>

      <h3 id="sec3-5">3.5 发电和负荷必须守的 5 条物理硬规矩</h3>
      <ol>
        <li><strong>半夜没太阳，光伏必须归零：</strong>只要输入气象里白天有正常光照（峰值 &gt; 15 W/m²），凡是辐射 ≤ 5 W/m² 的夜间时段，全部 5 套算法、P10–P90 区间上下界和在线兜底的光伏出力统统置 0；同时带了“传感器离线守卫”——如果整段历史辐射传感器坏了全是 0，不乱清零，保留模型学到的昼夜曲线。</li>
        <li><strong>不准超装机、不准超额定负荷：</strong>风电、光伏、负荷三类容量全部做上限封顶。比如额定 65 kW 的供暖制淡主机 <code>P007</code>，算出来的负荷绝不会冲出 65 kW。</li>
        <li><strong>纯点位绝不串库：</strong>纯风电（<code>P002/P004</code>）只训风电、只写 <code>renewgen.db</code>；纯光伏（<code>P005</code>）只训光伏；纯负荷（<code>P003/P006/P007</code>）只训负荷、只写 <code>load.db</code>。</li>
        <li><strong>没历史数据的新点位，冷启动按装机缩放：</strong>刚建好的点位还凑不够 64 条实测时，系统会借用演示基线并按新点位实际装机/额定负荷等比缩放，同时清零无关列，保证新点位第一天就能合理出数。</li>
        <li><strong>限电历史不拖后腿：</strong>明确标了弃电标志的样本，用理论可用功率训练评价；没标弃电标志的，按风速/辐照分箱做 P85 上包络去污，自动剔除出力掉到包络 45% 以下的疑似限电点。</li>
      </ol>

      <!-- ==================== 第 4 章 ==================== -->
      <h2 id="ch4">4. 周前、日前、日内怎么排班和起报</h2>
      <table>
        <thead><tr><th>尺度</th><th>步数</th><th>看多久</th><th>多久自动跑一次</th><th>系统自带定时任务</th></tr></thead>
        <tbody>
          <tr><td><strong>周前预测</strong> (<code>week_ahead</code>)</td><td class="mono">672 点</td><td>未来 7 天</td><td>每 7 天</td><td>气象：<code>SCH-WEATHER-WEEK-AHEAD</code> (P008,P009)<br>调度：<code>SCH-DEFAULT-WEEK-AHEAD</code> (P001,P002,P003)</td></tr>
          <tr><td><strong>日前短期</strong> (<code>day_ahead</code>)</td><td class="mono">96 点</td><td>未来 24 小时</td><td>每天一次</td><td>气象：<code>SCH-WEATHER-DAY-AHEAD</code> (P008,P009)<br>调度：<code>SCH-DEFAULT-DAY-AHEAD</code> (P001,P002,P003)</td></tr>
          <tr><td><strong>日内超短期</strong> (<code>ultrashort</code>)</td><td class="mono">16 点</td><td>未来 4 小时</td><td>每 15 分钟</td><td>气象：<code>SCH-WEATHER-ULTRASHORT</code> (P008,P009)<br>调度：<code>SCH-DEFAULT-ULTRASHORT</code> (P001,P002,P003)</td></tr>
        </tbody>
      </table>
      <div class="callout">
        <strong>为什么起报时间不会卡死在老日期？</strong><br>
        不管是气象还是新能源/负荷，软件都用了“48 小时智能起报锚点”：如果点位最近 48 小时内刚进了新实测，就紧接着最后一条实测往后算；如果库里实测是好几个月前的历史数据，起报时间自动切到<strong>当前 UTC 15 分钟整点</strong>，保证气象和发电、负荷永远对齐在今天，不会错位。
      </div>

      <!-- ==================== 第 5 章 ==================== -->
      <h2 id="ch5">5. 网页每个页面怎么用（全模块图解）</h2>

      <h3 id="sec5-0">5.0 顶栏、侧边栏与高频快捷键</h3>
      <ul>
        <li><strong>顶栏右边：</strong>带了<strong>「AI 助手」</strong>按钮（按 <code>Alt+A</code> 随时呼出/收起 DeepSeek + Harness 弹窗）、<strong>「说明书」</strong>下拉按钮（在线看、下 HTML、下 PDF）、刷新按钮、<strong>14 套主题零请求瞬切 + 中/英/俄三语</strong>切换、全屏和电子钟。<strong>点击电子钟可一键切换 <code>UTC</code> / <code>北京时间 (UTC+8)</code></strong>，全站曲线横轴与数据表时刻同步转换，消除 8 小时错位。</li>
        <li><strong>左侧导航栏：</strong>按键盘 <code>B</code> 一键藏起或拉出；点 <code>«</code> 缩成窄图标条把屏幕全让给图表；拖侧栏右边缘自由调宽（双击还原默认宽度）；选「悬浮」模式后点完自动收起。</li>
        <li><strong>URL 现场记忆与高频快捷键：</strong>切换业务域、点位、日期和尺度会自动写入浏览器地址栏（<code>domain/point/date/horizon</code>），刷新或复制链接分享都不丢现场；日常值班可直接用键盘 <code>/</code> 聚焦搜索、<code>R</code> 刷新当前页、<code>Alt+1/2/3</code> 切气象/新能源/负荷三域、<code>[</code> / <code>]</code> 翻前一日或后一日。</li>
        <li><strong>主区最上面一行：</strong>左边永远是<strong>「气象预测 / 新能源预测 / 负荷预测」</strong>三个业务域切换，点哪个域，下面的点位、模型、曲线和分库就全部切成哪个域，绝不混在一起。</li>
      </ul>
      {fig_topbar}

      <h3 id="sec5-1">5.1 全景大屏（<code>/screen</code>）</h3>
      <p>值班室大屏幕常驻页。顶栏一屏汇总全站装机、当日发电/负荷峰值、<strong>储能备用(峰)</strong>与三尺度合格率；主图头部带当前<strong>南极季相胶囊</strong>与<strong><code>P10-90</code></strong>置信带开关，并支持<strong><code>源荷 / 风光 / 备用 / 气象</code></strong>四个视角一键切换（切到「备用」可直接查看每 15 分钟建议储能旋转备用裕度曲线 <code>storage_reserve_kw</code>）；下方同步展示三尺度合格率仪表盘与三个数据库里最新的调度运行流水，点任意卡片均可直达对应明细页。</p>
      {fig_screen}
      {fig_screen_res}

      <h3 id="sec5-2">5.2 预测总览（<code>/home</code>）</h3>
      <p>单域驾驶舱，专门看当前选中业务域（气象、新能源或负荷）今天和明天的 15 分钟预测曲线。顶栏实时显示当前日期的南极季相（<code>极昼 / 极夜 / 过渡季</code>）与<strong><code>调度 CSV</code></strong>直出入口；三域主图均带<strong><code>P10-P90</code></strong>置信带一键开关；新能源与负荷域摘要卡同步给出建议储能旋转备用裕度（峰/均 kW）与 80% 区间覆盖率。</p>
      {fig_home}

      <h3 id="sec5-3">5.3 点位定义（<code>/points</code>）</h3>
      <p>管资产、管数据源的大本营。左边是按全网/场群/单机分好组的点位树，右上永远锁定显示当前选中点位的关键参数，下面通过标签页切换，不用跳页也不会闪白。</p>
      <ul>
        <li><strong>气象域：</strong>摘要表可以直接点<strong>「微气象校准（启用/关闭）」</strong>；下面有三个页签——<strong>站点地图</strong>（点空白处能带经纬度直接新建测站）、<strong>NWP 预报数据</strong>（赛马看 5 家天气谁准 + 点「★ 自动定权」+ 切编辑态拖曲线修数）、<strong>历史实测 (SAMP)</strong>（看和补录本地气象站实测）。</li>
        <li><strong>新能源 / 负荷域：</strong>下面有两个页签——<strong>设备与参数 / 负荷与参数</strong>（勾设备 → 点「同步装机/同步负荷」→ 设三尺度默认模型 → 保存）、<strong>历史实测 (SAMP)</strong>（新能源支持切「总出力 / 风电 / 光伏」分项编辑，空点位支持一键建 96 点录入表）。</li>
      </ul>
      {fig_pts_map}
      {fig_pts_nwp}
      {fig_pts_wx_samp}
      {fig_pts_ren}
      {fig_pts_load}

      <h3 id="sec5-4">5.4 模型训练（<code>/training</code>）</h3>
      <p>左边选点位，上面挑算法策略（5 选 1，含 <strong>梯度提升树 GBDT</strong>）和训练窗天数（14 / 30 / 90 天，按每天 96 个 15 分钟点准确换算），气象域还能单次覆写微气象校准开关，点<strong><code>▶ 训练并落盘</code></strong>即可；旁边提供<strong><code>↻ 一键滚动更新</code></strong>，按全局滚动窗口和防退化守卫直接重训当前点位生效模型（训练和滚动等慢操作自带旋转加载态防重复点击）。顶栏实时显示当前自动滚动状态，台账头部可一键直达「滚动策略」或「滚动审计 →」查看防退化保旧记录；左表直接列出每个落盘 JSON 模型的特性徽标（含 <code>GBDT</code> 与 <code>极昼/极夜/过渡季</code> 季相）、MAE、<strong><code>80%覆盖</code></strong>列与生效状态；右表记录每次训练的域、模型和样本数。</p>
      {fig_training}

      <h3 id="sec5-5">5.5 算法启动（<code>/launch</code>）</h3>
      <p>手动算一次和管定时自动算都在这里。左边多选树可以整组勾选，每个点位后面写清了现在挂的是哪个生效模型（含 <code>GBDT</code> 标识）；上面选周前 7d / 日前 24h / 日内 4h 点<strong><code>▶ 启动预测</code></strong>就行，也可以下拉挑某个历史模型版本（附季相标签）重跑对比；新能源/负荷域工具栏带<strong><code>调度 CSV</code></strong>一键下载含 <code>P10/P50/P90</code> 与储能备用的标准调度文件。左下管自动定时任务，右下看近期执行记录并支持失败「重试」。</p>
      {fig_launch}

      <h3 id="sec5-6">5.6 预测监视（<code>/realtime-monitor</code>）</h3>
      <p>用来盯紧单点预测到底漂没漂。顶栏 KPI 条同步显示<strong>覆盖率</strong>指标；左上把实时值和日内、日前、周前四条线叠在一张图上，右上角芯片可按需单看曲线，并带<strong><code>P10-P90</code></strong>芯片一键叠加半透明概率置信带（鼠标悬停十字准星浮窗同步读出 <code>P10–P90</code> 区间）；左上变量下拉会按点位装机自动裁剪（纯风电只出风电，纯光伏只出光伏）；支持按当日、当月、当年翻页，没数据时自动亮出「库内最新」主按钮一键跳转；右下误差矩阵标题同步透出当前预测带宽（如 <code>误差矩阵 (kW · 带宽 8.00)</code>）并给出三尺度的 MAE、RMSE、BIAS、R² 和合格率，点「导出 CSV」直接带走含 P10/P90 的完整明细。</p>
      {fig_monitor}

      <h3 id="sec5-7">5.7 周期统计（<code>/stats</code>）</h3>
      <p>给运行分析和写月报、年报用的。切日、月、年三种粒度，看每个时段的累计电量（kWh）或气象均值，以及平均偏差走势，下方带完整明细表和 CSV 导出。</p>
      {fig_stats}

      <h3 id="sec5-8">5.8 精度评价（<code>/evaluation</code>）</h3>
      <p>横向对比 5 套算法（含 GBDT 梯度提升树）谁最准、调权重发集成的地方。顶部 KPI 条精简为 5 项单行齐平（含 <strong>80% 覆盖率</strong>）；主图带<strong><code>P10-P90</code></strong>开关实时显隐概率置信带，鼠标移动时浮窗同步展示 <code>P10–P90</code> 区间；气象域支持「校准开关 + 风速/气温/辐射」切换，新能源多目标点支持「光伏 / 风电」切换；右侧「误差与权重」头部带当前<strong>极地季相胶囊</strong>，集成行直接标出半带宽（<code>±...</code>），并支持直接改权重、点「自动定权」「应用」或「★ 发布集成」；左下看预测 vs 实测散点图和正负残差；右下查历史评价记录，点「重评」「监视」或「刷新待评」。</p>
      {fig_eval}

      <h3 id="sec5-9">5.9 数据仓与设置（<code>/settings</code>）</h3>
      <p>管全局默认规矩和盯三库健康状态。上面改全局微气象校准开关、融合窗口、未知限电去污门槛、默认策略以及<strong>定时自动滚动更新</strong>（总开关、更新周期 24h/3d/7d、滚动窗口 14/30/90 天、防退化守卫开关），面板右上角可直接点<strong><code>↻ 立即全站滚动</code></strong>或<strong><code>滚动审计 →</code></strong>直达日志页核查守卫结果；左下方两张全宽表直接看各气象站的 <code>1/RMSE²</code> 自动定权结果以及本地微气象站接入清单；右边看三个 SQLite 文件路径、RTDB Native 状态、Schema 版本和 7 张核心表的实时条数。</p>
      {fig_settings}

      <h3 id="sec5-10">5.10 运行日志（<code>/logs</code>）</h3>
      <p>出问题查账、做运维审计的地方。上面三张小图一眼看成功率、周前/日前/日内各自跑了多少次、哪些点跑得最勤；下面分「预测运行」「模型训练」「滚动修正」「弃电事件」4 个标签，工具栏一行塞进了「域 / 点位 / 状态 / 导出 CSV」四个控件。「预测运行」可直查每次调用的磁盘模型，「滚动修正」清晰标出每次自动/手动重训的算法、季相、守卫结果（<code>已切新版</code> 或 <code>防退化保旧</code>）以及新旧版本 MAE 对比。</p>
      {fig_logs}
      {fig_logs_rolling}
      {fig_logs_curtail}

      <h3 id="sec5-11">5.11 AI 调度控制台浮窗（DeepSeek + Agent Harness · 50+ 并发隔离）</h3>
      <p>面向一线值班员、调度员与多终端协同运维的实用化 AI 控制台。点击顶栏<strong><code>AI 助手</code></strong>、右下角轻浮按钮或按键盘<strong><code>Alt+A</code></strong>即可随时呼出（支持 8 向边缘/四角拖拽调节窗口大小、标题栏拖拽移动、双击标题栏最大化/还原、双击右下角复位默认尺寸与 <code>Esc</code> 收起，并自动钳制在视口内记忆尺寸位置），100% 跟随主画面 14 套深浅主题与中/英/俄三语切换，并自动感知当前页面的业务域、点位、预测尺度、日期、南极季相与当前终端隔离 ID。</p>
      <ul>
        <li><strong>左侧历史指令栏（浏览 / 筛选 / 安全删除）：</strong>自动持久化每终端专属的历史指令与结果，支持关键字、时间范围与状态多维筛选、右侧拖拽调宽、收起/钉住及右键菜单；删除单条或清空历史时强制弹出模态二次确认框（默认聚焦安全「取消」项），运行中的活跃指令受保护禁止误删。</li>
        <li><strong>「日志 / 结果 / 分屏」三态主区与独立结果页：</strong>支持在对话日志流、全幅独立「结果」页及可调宽度的左右「分屏」视图间一键切换；独立结果页完整渲染 Markdown 表格、折叠思考链、工具轨迹表与业务直达按钮，顶部集成上一份/下一份切换、打印、导出同主题 HTML 及全屏查看。</li>
        <li><strong>指令排队、实时插入（Steer）与运行中止：</strong>任务运行期间连续提交的指令自动进入底部<strong>「等候序列」</strong>托盘，支持上移/下移/拖拽排序、<strong><code>↳ 插入当前</code></strong>（将补充/修正指令实时注入正在执行的多步推理）、撤回编辑 <code>✎</code>、单条删除 <code>×</code>、运行时一键中止以及输入框 <code>ArrowUp/Down</code> 翻阅历史命令。</li>
        <li><strong>DeepSeek 在线 + 极地离线 Harness + 14 个 MCP 工具审批闭环：</strong>点右上角<strong><code>⚙</code></strong>可配置 <code>DeepSeek API Key</code>（数据库脱敏存储永不回传明文）、切换 <code>deepseek-chat</code> / <code>deepseek-reasoner</code>、设最大工具步数并一键<strong>「测试连通」</strong>；无外网时平滑进入<strong>「离线 Harness」</strong>照常查询真实三库。9 个只读工具自动执行，涉及触发预测、训练切模型、滚动更新、发布集成或改 NWP 权重时强制挂起人工审批卡片，确认后才落库执行并自动刷新主界面。</li>
        <li><strong>50+ 多人独立并发零冲突：</strong>每个浏览器终端自动分配持久化 <code>client_id</code>（随 <code>X-Client-Id</code> 头传递），会话上下文、历史记录、指令插入/中止与高危审批单均按终端硬隔离，50 人以上同时在线使用互不串台、互不误删。</li>
      </ul>
      {fig_ai}

      <!-- ==================== 第 6 章 ==================== -->
      <h2 id="ch6">6. 手把手实战示例教学（每一步都有截图）</h2>
      <p>
        光看按钮介绍不如跟着走几遍真实任务。下面准备了 <strong>9 个现场全场景完整操作示例（共 34 步，无图无真相，每一步均配专属高清实景截图且严格适配 A4 宽度）</strong>，涵盖点位建模、NWP 赛马、微气象校准、三尺度预测、集成发布、AI 控制台全功能、主题三语/时区/说明书与 GBDT 自动滚动防退化审计。
      </p>

      <section class="tutorial-section" id="tut1">
        <div class="tutorial-head">
          <h3>示例 1：新建一个光伏点位、绑定设备同步装机并补录 96 点实测</h3>
          <span class="tutorial-tag">4 步 · 新能源点位定义</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>站上新装了一组屋顶光伏（或者新划了一个负荷区），需要录入系统、挂上对应设备和气象站，再补一份初始历史数据方便训练模型。
        </div>
        <div class="tutorial-steps-wrap">{tut1_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>新点位出现在左侧树里，摘要表装机数字正确；给它跑一次日前预测，只会往 <code>renewgen.db</code> 写 96 行，<code>load.db</code> 保持 0 行，而且半夜没太阳时段光伏严格为 <code>0.00 kW</code>。
        </div>
      </section>

      <section class="tutorial-section" id="tut2">
        <div class="tutorial-head">
          <h3>示例 2：5 个气象数据源不知道哪个更准，怎么赛马并自动定权？</h3>
          <span class="tutorial-tag">4 步 · 多源 NWP 赛马</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>手里接了好几家天气预报，不想靠感觉拍脑袋分权重，希望系统拿历史实测当裁判，风速、气温、辐射分开选优。
        </div>
        <div class="tutorial-steps-wrap">{tut2_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>「★ 多源 NWP 加权融合」的 RMSE 低于落后单源；在「数据仓与设置」能看到两个气象站三要素各自的主导信源权重，后续训练和预测自动按这套权重融合。
        </div>
      </section>

      <section class="tutorial-section" id="tut3">
        <div class="tutorial-head">
          <h3>示例 3：在线对比「纯公开 NWP」和「本地微气象校准」到底差多少</h3>
          <span class="tutorial-tag">3 步 · 微气象校准开关</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>想验证本地自动气象站/测风塔的历史实测到底能把预报误差压低多少，或者现场传感器检修时需要临时把本地校准关掉。
        </div>
        <div class="tutorial-steps-wrap">{tut3_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>通过同页切换直观看到 <code>P008</code> 风速 MAE 从 <code>0.392 m/s</code> 降至 <code>0.095 m/s</code>（R² 从 <code>0.895</code> 升至 <code>0.991</code>）；掌握单点一键关闭校准的应急保底手法。
        </div>
      </section>

      <section class="tutorial-section" id="tut4">
        <div class="tutorial-head">
          <h3>示例 4：混合站 P001 在新能源域和负荷域各自训练不同模型，互不覆盖</h3>
          <span class="tutorial-tag">3 步 · 分域独立建模</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong><code>P001</code> 既是全网发电汇总、也是全网总负荷。发电适合用「分段非线性增强」，负荷适合用「周期相似日加权」，两边各训各的互不打架。
        </div>
        <div class="tutorial-steps-wrap">{tut4_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>两个业务域在台账里同时各自保留一个绿色的 <code>生效</code> 模型；去「算法启动」能看到各自对应的生效模型短码，启动预测各写各的分库。
        </div>
      </section>

      <section class="tutorial-section" id="tut5">
        <div class="tutorial-head">
          <h3>示例 5：执行周前 / 日前 / 日内三尺度预测，并在预测监视核验收敛</h3>
          <span class="tutorial-tag">3 步 · 三尺度排班与监视</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>日常值班需要同时备齐 7 天、24 小时和 4 小时三套预测，并在监视页确认离实时越近、误差是不是真的在逐步缩小。
        </div>
        <div class="tutorial-steps-wrap">{tut5_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>三个尺度都写入正确行数（672 / 96 / 16）且起报时间自动对齐当前 UTC；四线监视清晰展示误差收敛，切纯风电 <code>P002</code> 时变量自动只留风电。
        </div>
      </section>

      <section class="tutorial-section" id="tut6">
        <div class="tutorial-head">
          <h3>示例 6：微调权重发布集成曲线、日志追溯模型并对接下游调度 API</h3>
          <span class="tutorial-tag">4 步 · 集成发布与系统对接</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>单模型各有千秋时，把 5 套模型（含 GBDT）按最优权重合成一条正式曲线和 P10–P90 置信带发布入库，在日志里查清来龙去脉，并交给下游 EMS 调度程序直接拉走（同时拿到储能建议备用裕度）。
        </div>
        <div class="tutorial-steps-wrap">{tut6_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>发布集成后生成 <code>ENS-*</code> 记录并自动完成评价；日志页能按域和点位查到具体模型编号；<code>curl</code> 拉取 <code>/api/dispatch-input</code> 立即拿到 96 行标准调度曲线。
        </div>
      </section>

      <section class="tutorial-section" id="tut7">
        <div class="tutorial-head">
          <h3>示例 7：AI 调度控制台全流程实战（配置 / 独立结果 / 分屏跟随 / 排队插入 / 审批 / 删除确认）</h3>
          <span class="tutorial-tag">6 步 · AI 控制台全交互</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>一线值班员与多终端协同运维（支持 ≥50 人同时独立使用不冲突）通过 AI 控制台查询真实调度简报与五模型精度、多指令排队并实时插入补充要求、在独立结果页导出或打印报告，并通过人工审批安全执行写库任务。
        </div>
        <div class="tutorial-steps-wrap">{tut7_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>AI 控制台可自由 8 向缩放并 100% 跟随主画面深浅主题；历史栏支持筛选与二次确认删除；结果页与分屏视图清晰无溢出；排队、插入与中止流畅响应；高危写库未经人工确认绝不修改三库。
        </div>
      </section>

      <section class="tutorial-section" id="tut8">
        <div class="tutorial-head">
          <h3>示例 8：切换 14 套深浅主题、中/英/俄三语、UTC/北京时间、说明书下载与大屏储能备用</h3>
          <span class="tutorial-tag">4 步 · 全局定制与大屏视角</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>国际科考站多语种协同值班、白天/极夜值班室光线切换浅色/深色风格、统一切换北京时间对齐报表、下载离线说明书，以及在全景大屏直接盯紧每 15 分钟储能旋转备用需求。
        </div>
        <div class="tutorial-steps-wrap">{tut8_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>中/英/俄三语与 14 套主题零请求瞬切且不溢出；电子钟一键在 <code>UTC</code> 与 <code>北京时间 (UTC+8)</code> 间切换；说明书支持在线阅读与离线 HTML/PDF 下载；大屏「备用」视角清晰绘出 <code>storage_reserve_kw</code> 与 <code>P10–P90</code> 置信带。
        </div>
      </section>

      <section class="tutorial-section" id="tut9">
        <div class="tutorial-head">
          <h3>示例 9：使用梯度提升树 (GBDT) 建模、开启定时自动滚动更新与核查防退化守卫审计</h3>
          <span class="tutorial-tag">3 步 · 跨季自适与防退化</span>
        </div>
        <div class="tutorial-intro">
          <strong>什么场景会用到：</strong>南极极昼与极夜交替期间，希望系统使用 27 维极地特征的 GBDT 模型自动跟进最新实测，并在遇到脏数据或误差劣化时由防退化守卫自动拦截保旧，同时留下可核查审计台账。
        </div>
        <div class="tutorial-steps-wrap">{tut9_steps}</div>
        <div class="tutorial-result">
          <strong>做完怎么算成功：</strong>模型训练页清晰展示 GBDT 策略、季相与 <code>80%覆盖</code>；设置页开启自动滚动与防退化守卫；运行日志「滚动修正」标签准确记录每次 <code>已切新版</code> 或 <code>防退化保旧</code> 及新旧 MAE 对比。
        </div>
      </section>

      <!-- ==================== 第 7 章 ==================== -->
      <h2 id="ch7">7. 怎么判断预测准不准（评价指标大白话对照）</h2>
      <table>
        <thead><tr><th>页面上的指标</th><th>公式</th><th>大白话怎么看</th></tr></thead>
        <tbody>
          <tr><td><strong>MAE</strong></td><td class="mono">mean(|预测 - 实测|)</td><td>平均每次差多少（单位跟物理量一样，比如差 0.5 kW 或 0.8 m/s），越小越好。</td></tr>
          <tr><td><strong>RMSE</strong></td><td class="mono">√mean((预测 - 实测)²)</td><td>和 MAE 类似，但对“偶尔错得很离谱的大偏差”罚得更重，自动定权主要看它。</td></tr>
          <tr><td><strong>BIAS</strong></td><td class="mono">mean(预测 - 实测)</td><td>看模型是不是总偏高（正数）或总偏低（负数），越接近 0 越说明没系统性跑偏。</td></tr>
          <tr><td><strong>nMAE%</strong></td><td class="mono">MAE / 参考量级 × 100%</td><td>换成百分比方便跨点位比。气象项内置了物理底限，避免 0°C 或半夜 0 辐射把百分比除爆。</td></tr>
          <tr><td><strong>R²</strong></td><td class="mono">1 - 残差平方和/总波动</td><td>越接近 1 说明曲线走势贴得越紧（0.9 以上非常优秀）。</td></tr>
          <tr><td><strong>合格率 (%)</strong></td><td class="mono">落在容差内的点数占比</td><td>调度考核最直接的数字。气象按实用容差判合格：风速 <code>±1.5 m/s</code>、气温 <code>±2.0°C</code>、辐射 <code>±50 W/m²</code>。</td></tr>
          <tr><td><strong>80% 覆盖率 (PICP)</strong></td><td class="mono">实测落在 [P10, P90] 内的占比</td><td>检验概率置信带准不准：理论理想值在 80% 附近，过低说明区间偏窄、风险低估，过高说明过于保守。</td></tr>
          <tr><td><strong>储能建议备用 (kW)</strong></td><td class="mono">(负荷P90-P50) + (新能源P50-P10)</td><td>调度接口同步提供的旋转备用裕度，同时兜底“负荷意外上冲 + 风光意外掉出力”两头风险。</td></tr>
        </tbody>
      </table>
      <p>另外，纯风电点评价时系统只算风电、绝不把全 0 的光伏列掺进去拉低均误差；已确认限电的时段统一按理论可用功率对账。</p>

      <!-- ==================== 第 8 章 ==================== -->
      <h2 id="ch8">8. 三个数据库里存了什么、怎么接 RTDB</h2>
      <p>
        默认数据目录在 <code>D:\\codex\\workspace\\realtime\\qinling\\sqldb\\forecast\\</code>，拆成三个 SQLite3（WAL 模式）文件，全带 RTDB Native 目录表，外部 RTDB 工具直接就能打开读写：
      </p>
      <table>
        <thead><tr><th>文件名</th><th>改路径用的环境变量</th><th>核心表</th><th>存什么</th></tr></thead>
        <tbody>
          <tr>
            <td class="mono">renewgen.db</td>
            <td class="mono">FORECAST_RENEWGEN_DB_PATH</td>
            <td><code>renewgen_measurements</code>, <code>renewgen_forecasts</code>, <code>curtailment_events</code>, <code>forecast_points</code>, <code>model_registry</code>, <code>training_runs</code>, <code>forecast_runs</code>, <code>forecast_schedules</code>, <code>forecast_evaluations</code>, <code>ensemble_weights</code></td>
            <td>风光实测/预测与弃电事件，外加全站共用的点位表、模型注册表（带 <code>domain</code> 分域列）、运行日志与评价表。</td>
          </tr>
          <tr>
            <td class="mono">load.db</td>
            <td class="mono">FORECAST_LOAD_DB_PATH</td>
            <td><code>load_measurements</code>, <code>load_forecasts</code></td>
            <td>只存负荷实测和负荷预测，和新能源物理分开。</td>
          </tr>
          <tr>
            <td class="mono">weather.db</td>
            <td class="mono">FORECAST_WEATHER_DB_PATH</td>
            <td><code>weather_observations</code>, <code>weather_forecasts</code>, <code>nwp_sources</code>, <code>nwp_forecasts</code></td>
            <td>本地微气象实测、5 家 NWP 预报缓存和气象预测输出。</td>
          </tr>
        </tbody>
      </table>
      <p>训练好的模型权重单独落盘在 <code>docs/models/MDL-*.json</code>（可用 <code>FORECAST_MODEL_DIR</code> 改路径），明文 JSON，随时可审计、可备份。</p>

      <!-- ==================== 第 9 章 ==================== -->
      <h2 id="ch9">9. 外部系统与 AI 智能体怎么接入（REST API + 官方 MCP）</h2>
      <h3 id="sec9-1">9.1 REST API 接口速查</h3>
      <table>
        <thead><tr><th>用途</th><th>方法与路径</th><th>常用参数</th></tr></thead>
        <tbody>
          <tr><td>健康检查与 RTDB 读写</td><td class="mono">GET /api/health<br>GET /api/rtdb/catalog<br>GET|POST /api/rtdb/table</td><td>查三库路径、表行数与 MCP 发现元数据；按 <code>db=renewgen|load|weather&amp;table=...</code> 标准读写任意表</td></tr>
          <tr><td>点位与设备</td><td class="mono">GET|POST /api/points<br>DELETE /api/points/&lt;id&gt;<br>GET /api/model-devices</td><td>按 <code>domain / scope_level</code> 筛点位；查站区设备清单</td></tr>
          <tr><td>天气源与微气象校准</td><td class="mono">POST /api/nwp-fetch<br>GET /api/nwp-compare<br>POST /api/nwp-weights/auto<br>POST /api/micro-weather/config</td><td>拉最新 5 源 NWP、查赛马对比、按要素 <code>1/RMSE²</code> 自动定权、改单点微气象校准开关</td></tr>
          <tr><td>实测数据写入</td><td class="mono">POST /api/weather-observations<br>POST /api/nwp-forecasts<br>POST /api/energy-measurements</td><td>批量写入微气象、NWP 或风光/负荷实测（支持 <code>rows</code> 数组）</td></tr>
          <tr><td>训练与滚动更新</td><td class="mono">POST /api/train<br>POST /api/model-update<br>GET /api/rolling-update/status<br>POST /api/rolling-update/run</td><td>离线训练（含 <code>gbdt_tree</code>）、单点滚动重训、查全站自动滚动策略状态或一键触发带防退化守卫的滚动更新</td></tr>
          <tr><td>启动预测与供调度</td><td class="mono">POST /api/run<br>POST /api/run/retry<br>GET /api/dispatch-input</td><td>手动/API 触发预测（支持指定 <code>model_id</code> 与 <code>domain</code>）；EMS 拉取含 <code>P10/P50/P90</code> 与 <code>storage_reserve_kw</code> 的 JSON/CSV 调度曲线</td></tr>
          <tr><td>监视统计与评价</td><td class="mono">GET /api/realtime-monitor<br>GET /api/period-stats<br>POST /api/ensemble/compare<br>POST /api/evaluate-pending</td><td>四线监视、日/月/年统计、多模型对比定权发布集成、批量补评历史运行</td></tr>
          <tr><td>官方 MCP 协议入口</td><td class="mono">POST|GET|DELETE /mcp<br>POST|GET|DELETE /api/mcp</td><td>官方 MCP Python SDK Streamable HTTP 端点，支持 <code>initialize</code> / <code>tools/*</code> / <code>resources/*</code> / <code>prompts/*</code></td></tr>
          <tr><td>AI 调度助手 (Harness)</td><td class="mono">GET|POST /api/ai/config<br>POST /api/ai/test<br>POST /api/ai/chat<br>POST /api/ai/steer<br>POST /api/ai/cancel<br>POST /api/ai/approve<br>GET|DELETE /api/ai/history<br>POST /api/ai/history/clear<br>GET /api/ai/stats</td><td>配置读写（Key 脱敏）与连通测试、多步对话、实时插入指令与中止、人工审批、分用户历史查询/单删/清空及并发运行态势（全链路支持 <code>X-Client-Id</code> 多终端硬隔离）</td></tr>
          <tr><td>说明书在线与下载</td><td class="mono">GET /docs/manual<br>GET /api/manual/download?format=html|pdf</td><td>在线阅读本手册，或以附件方式下载离线 HTML / 印刷版 PDF</td></tr>
        </tbody>
      </table>

      <h3 id="sec9-2">9.2 官方 MCP 协议接入（Streamable HTTP 与安全分级）</h3>
      <p>
        平台已内置基于官方 <strong>MCP Python SDK（<code>mcp / FastMCP</code>）</strong> 的标准服务端，AI 智能体或统一调度网关可直接对接查询预测、做精度诊断或在确认后触发建模更新。推荐统一使用 <strong>Streamable HTTP</strong>：主 Web 服务启动后即在同一端口直接开放 <code>POST /mcp</code> 与 <code>POST /api/mcp</code>（零额外进程，与网页共享同一三库与缓存）；也支持通过 <code>scripts/run_mcp_server.py</code> 独立启动（默认 <code>127.0.0.1:18766</code>）或兼容 <code>stdio</code> 模式，配置示例见 <code>docs/mcp-config.example.json</code>。
      </p>
      <div class="callout">
        <strong>命名与高危写操作安全规矩：</strong><br>
        全部 14 个工具统一带模块前缀 <code>forecast_</code>，且将「只读查询」与「改权重 / 发布调度 / 切线上模型」彻底拆开，并在 MCP 协议的 <code>annotations</code>（<code>readOnlyHint</code> / <code>destructiveHint</code>）与 <code>meta.risk_level</code> / <code>meta.requires_confirmation</code> 中显式标注，方便客户端和网关做二次确认拦截。
      </div>
      <table>
        <thead><tr><th>安全分级</th><th>协议标注</th><th>工具名清单（统一 <code>forecast_</code> 前缀）</th></tr></thead>
        <tbody>
          <tr>
            <td><strong>[只读]</strong><br>9 个工具</td>
            <td class="mono">readOnlyHint=true<br>destructiveHint=false<br>risk_level="read"</td>
            <td><code>forecast_get_system_health</code>（三库健康与极地季相）、<code>forecast_list_points</code>（点位台账）、<code>forecast_get_overview</code>（全景总览）、<code>forecast_get_dispatch</code>（调度曲线与 <code>storage_reserve_kw</code>）、<code>forecast_get_realtime_monitor</code>（四线监视与误差矩阵）、<code>forecast_get_period_stats</code>（日/月/年统计）、<code>forecast_list_models_and_runs</code>（模型与滚动审计）、<code>forecast_compare_nwp_sources</code>（NWP 赛马与微气象对比）、<code>forecast_compare_models</code>（5 模型精度比武）</td>
          </tr>
          <tr>
            <td><strong>[写库]</strong><br>1 个工具</td>
            <td class="mono">readOnlyHint=false<br>destructiveHint=false<br>risk_level="write"</td>
            <td><code>forecast_run_prediction</code>（按指定点位、业务域与尺度执行真实预测计算并持久化入分库）</td>
          </tr>
          <tr>
            <td><strong>[高危写库]</strong><br>4 个工具</td>
            <td class="mono">readOnlyHint=false<br>destructiveHint=true<br>requires_confirmation=true</td>
            <td><code>forecast_optimize_nwp_weights</code>（覆盖线上 NWP 融合权重）、<code>forecast_publish_ensemble</code>（发布 5 模型加权集成曲线至调度库）、<code>forecast_train_model</code>（训练新模型并切换线上生效版本）、<code>forecast_run_rolling_update</code>（触发单点或全站跨季滚动重训，默认启用防退化守卫）</td>
          </tr>
        </tbody>
      </table>
      <p>
        除工具外，服务端同时提供 5 个只读 <strong>Resources</strong>（<code>forecast://health</code>、<code>forecast://points</code>、<code>forecast://rolling-status</code>、<code>forecast://dispatch/{{point_id}}/{{horizon}}</code>、<code>forecast://models/{{domain}}</code>）和 3 套极地运维 <strong>Prompts</strong>（<code>forecast_daily_dispatch_briefing</code>、<code>forecast_accuracy_diagnosis_report</code>、<code>forecast_seasonal_rolling_audit</code>）。
      </p>
      <div class="callout">
        <strong>≥50 人高并发独立 AI 交互架构保障（实测 60 路齐发零冲突）：</strong><br>
        Web 服务端采用 <code>HighConcurrencyHTTPServer</code>（TCP 监听队列 <code>request_queue_size=256</code>）；AI 历史采用独立 SQLite WAL 物理分库（<code>ai_history.db</code>，联合主键 <code>(client_id, task_id)</code> 与 <code>(client_id, created_ts DESC)</code> 索引 + 60s <code>busy_timeout</code> + 写冲突退避重试），与核心预测三库彻底解耦；工具调用在工作线程同步直通执行消除 Windows EventLoop 抖动，上游 DeepSeek 复用 128 路共享长连接池，内存会话池容量 <code>512</code>、待审批池容量 <code>1024</code>（30 分钟 TTL 自动清理），并严格按 <code>client_id</code> 校验审批/插入/中止归属，杜绝跨用户越权与串台。
      </div>
      {fig_mcp_stats}

      <!-- ==================== 第 10 章 ==================== -->
      <h2 id="ch10">10. 怎么启动、怎么测试、常见毛病怎么查</h2>
      <h3>10.1 运行环境与常用命令（Python 3.11+）</h3>
<pre><code># 0. 安装运行与测试依赖（基线要求 Python 3.11+，含 numpy / pandas / 官方 mcp SDK）
python -m pip install -e ".[dev]"

# 1. 启动 Web 服务（默认 18765 端口，同时拉起后台定时调度、Streamable HTTP /mcp 与 AI 助手 /api/ai/*）
python scripts/serve_web.py --host 127.0.0.1 --port 18765

# 2. 如需单独运行 MCP 服务（默认 Streamable HTTP 18766 端口，也支持 --transport stdio）
python scripts/run_mcp_server.py --transport streamable-http --host 127.0.0.1 --port 18766

# 3. 跑一遍全量自动化测试（全部在临时目录隔离跑，绝对不碰生产三库）
python -m pytest tests -v

# 4. 以后改了说明书文字或换了截图，一行命令重新生成 HTML 和 PDF
python scripts/build_manual.py</code></pre>

      <h3>10.2 常见毛病速查</h3>
      <table>
        <thead><tr><th>遇到什么情况</th><th>多半是什么原因</th><th>怎么快速解决</th></tr></thead>
        <tbody>
          <tr><td>今天的大屏或监视页曲线是空的</td><td>要么还没对今天跑过预测，要么库里只有历史日期的实测</td><td>想看历史就点高亮的 <code>库内最新</code>；想看今天就去「算法启动」跑一遍周前/日前/日内（起报时间自动对齐今天）</td></tr>
          <tr><td>精度评价提示“暂无可验证实测”</td><td>所选点位（比如 <code>P002~P007</code>）在那个日期还没录入实测真值</td><td>到「点位定义 → 历史实测 (SAMP)」补录，或通过 <code>POST /api/energy-measurements</code> 灌入至少 32 点实测</td></tr>
          <tr><td>本地气象站坏了，怕把预报带偏</td><td>风杯结冰或探头离线传回异常实测</td><td>去「点位定义」气象摘要表点一下该站的 <code>启用 → 关闭</code>，立刻切回纯公开多源 NWP</td></tr>
          <tr><td>某家天气源接口突然报错或出怪数</td><td>海外网络波动或第三方接口抽风</td><td>≥3 个源在线时后台自动踢掉离群源；必要时在 NWP「编辑」态手动修一下曲线保存</td></tr>
          <tr><td>执行记录显示「在线兜底」没用磁盘模型</td><td>该点位在当前域、当前周期还没训过模型，或者临时开关了与旧模型相反的校准模式</td><td>去「模型训练」对应域和周期点一次 <code>▶ 训练并落盘</code>，立刻生成并激活新模型</td></tr>
          <tr><td>AI 助手显示「离线 Harness」模式</td><td>尚未配置 <code>DeepSeek API Key</code> 或当前处于南极无外网环境</td><td>离线模式仍可直接用 4 个快捷指令查真库与审批执行；有外网时点弹窗右上角 <code>⚙</code> 填入 API Key 并点「测试连通」即可切入 DeepSeek 在线多轮推理</td></tr>
        </tbody>
      </table>

      <!-- ==================== 第 11 章 ==================== -->
      <h2 id="ch11">11. 项目总结</h2>
      <p>
        到这里，这套面向南极秦岭站高比例新能源微电网的预测平台，已经从“能演示的原型”完整走到了“三域独立、物理合规、可离线交付、能真接调度”的工程实用阶段。回头盘一盘整个项目，核心成果和接下来的发力点都很清楚：
      </p>
      <h3>11.1 已经扎实落地的核心成果</h3>
      <ul>
        <li><strong>三大专业域全部打通且边界干净：</strong>气象、新能源、负荷从数据库分仓、模型注册表、预测计算到网页操作台全部彻底解耦。纯新能源点、纯负荷点零跨库串写，混合站 <code>P001</code> 两域模型各自独立生效，互不踩脚。</li>
        <li><strong>5 套算法（含 GBDT 梯度提升树）与跨季自适全面落地：</strong>除 4 套岭回归与物理增强策略外，正式引入含 27 维极昼/极夜跨季特征的 <code>gbdt_tree</code>（自动检测 LightGBM，无重依赖时无缝运行内置纯 NumPy 梯度提升回归树并明文 JSON 落盘）；彻底消除了气象同刻泄露与低温负荷双倍正偏，全 5 套算法严格遵守夜间光伏归零与装机容量封顶。</li>
        <li><strong>概率区间预测与定时滚动防退化一次配齐：</strong>验证残差共形校准输出 <code>P10/P50/P90</code> 概率置信带、80% 区间覆盖率与每步储能建议旋转备用裕度（<code>storage_reserve_kw</code>），并接入精度评价、实时监视图表与调度直出 API；后台排班支持按 24h/3d/7d 自动滚动重训，自带防退化守卫，新版本误差劣化超 5% 自动保旧并留痕审计。</li>
        <li><strong>高性能工程底座与安全加固：</strong>后端全面启用 SQLite 线程局部长连接复用、三库 6 张时序表标准化时间表达式索引、<code>query_daily_bundle()</code> 6 条 SQL 批量合并查库与静态资源 <code>ETag 304</code> 缓存；静态目录采用严格白名单阻断源码越权访问，后台自动/手动滚动重训加装 <code>_ROLLING_LOCK</code> 并发防重入锁。</li>
        <li><strong>官方 MCP 智能体协议与 50+ 并发 AI 控制台双闭环：</strong>基于官方 MCP Python SDK（<code>FastMCP</code>，Python 3.11+ 基线）在主服务同端口直接提供 Streamable HTTP（<code>/mcp</code> 与 <code>/api/mcp</code>，兼容 <code>stdio</code>），暴露 14 个带 <code>forecast_</code> 前缀的标准工具（9 只读 / 1 写库 / 4 高危写库显式标注 <code>destructiveHint</code> 与 <code>requires_confirmation</code>）、5 个只读 Resources 与 3 套极地调度 Prompts；Web 端配套 8 向可调尺寸、100% 主题跟随的 AI 控制台浮窗（<code>Alt+A</code> 呼出），集成历史筛选/二次确认删除、独立「结果 / 分屏」页（打印、导出同主题 HTML、全屏）、等候序列指令排队/实时插入/撤回/删除与高危人工审批；后端通过 <code>HighConcurrencyHTTPServer(256)</code>、独立 WAL 历史分库 <code>ai_history.db</code>、同步直通工具执行、128 共享连接池与 512 会话池，稳定支撑 ≥50 人独立并发使用零冲突。</li>
        <li><strong>人机界面与测试兜底双保障：</strong>全站 10 个模块按高密度工控台打磨，支持 14 套主题零请求瞬切、中/英/俄三语切换、UTC/北京时间一键切换、URL 现场记忆、值班快捷键、曲线拖拽编辑与 A4 版图文说明书在线/离线双格式下载；配套 68 项全量自动化单元测试与端到端回归测试（含 MCP 协议握手、60 人高并发 AI 隔离压测与 50 人并行 DeepSeek 多步推理+<code>steer/cancel</code> 压测），每次改动跑一遍即可确保零回归。</li>
      </ul>
      <h3>11.2 现场上线最关键的前提与日常运维建议</h3>
      <ul>
        <li><strong>尽快把各点位真实 SAMP 实时数据接进来：</strong>目前演示库里只有 <code>P001</code> 和气象站 <code>P008/P009</code> 存了较完整的历史实测，<code>P002~P007</code> 仍靠冷启动按装机缩放跑。现场一旦把每台风机、光伏阵列和负荷支路的真实 15 分钟实测陆续灌进对应分库，GBDT 树模型、自动定权和共形置信带的精度优势会立刻成倍发挥出来。</li>
        <li><strong>持续保持自动滚动更新与防退化守卫开启：</strong>随着南极春、夏、秋、冬完整周期的实测入库，在「数据仓与设置」保持自动滚动更新（推荐 24h / 30 天窗口）和「防退化守卫」开启，模型会在极昼满发与极夜低辐射切换期平滑演进，同时避免单日脏数据污染线上生效版本。</li>
        <li><strong>把 <code>storage_reserve_kw</code> 接入下游 EMS 备用计划：</strong>储能能量管理系统在拉取 <code>/api/dispatch-input</code> 时，建议同时读取点预测（P50）与建议旋转备用（<code>storage_reserve_kw</code>），在极端下降风或光伏云遮骤降时段提前预留充放电空间。</li>
      </ul>

      <footer class="doc-footer">
        <span>南极考察站高比例新能源预测平台 · 软件使用与技术说明书（v3.8）</span>
        <span>在线阅读：<code>/docs/manual</code> · 离线下载：<code>/api/manual/download?format=html|pdf</code></span>
      </footer>
    </main>
  </div>
</body>
</html>
"""


def _find_headless_browser() -> Path | None:
    candidates = [
        Path(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"),
        Path(r"C:\Program Files\Google\Chrome\Application\chrome.exe"),
        Path(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"),
    ]
    for path in candidates:
        if path.is_file():
            return path
    for cmd in ("msedge", "chrome", "chromium", "google-chrome"):
        found = shutil.which(cmd)
        if found:
            return Path(found)
    return None


def build_pdf(html_path: Path, pdf_path: Path) -> None:
    browser = _find_headless_browser()
    if browser is None:
        raise RuntimeError("未找到可用的无头 Edge/Chrome 浏览器，无法生成 PDF")
    file_url = html_path.resolve().as_uri()
    cmd = [
        str(browser),
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--no-pdf-header-footer",
        f"--print-to-pdf={pdf_path.resolve()}",
        file_url,
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if proc.returncode != 0 or not pdf_path.is_file() or pdf_path.stat().st_size < 1024:
        cmd[1] = "--headless"
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if not pdf_path.is_file() or pdf_path.stat().st_size < 1024:
        raise RuntimeError(f"PDF 生成失败: rc={proc.returncode}, stderr={proc.stderr}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成《南极考察站高比例新能源预测平台 · 软件说明书》HTML 与 PDF")
    app_config.add_config_arguments(parser)
    args = parser.parse_args(argv)
    app_config.apply_cli_config(args)

    DOCS_DIR.mkdir(parents=True, exist_ok=True)
    html_text = build_html()
    HTML_OUT.write_text(html_text, encoding="utf-8")
    img_count = html_text.count("data:image/png;base64,")
    print(f"[manual] HTML 已生成: {HTML_OUT} ({HTML_OUT.stat().st_size / 1024:.1f} KB, 内嵌截图 {img_count} 张)")
    build_pdf(HTML_OUT, PDF_OUT)
    header = PDF_OUT.read_bytes()[:8]
    assert header.startswith(b"%PDF-"), f"生成的 PDF 文件头异常: {header!r}"
    print(f"[manual] PDF  已生成: {PDF_OUT} ({PDF_OUT.stat().st_size / 1024:.1f} KB)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
