# 跨模块统一 `config.py` 共性规范与标准模板

本规范用于统一 `D:\codex` 下各主要模块（`forecast`、`pas`、`scada`、`agc`、`schedule`、`report`、`graph_modeling_platform`、`rtdb`、`formula`、`power_plan_web`、`fes`、`samp`、`simulator`）的公共运行配置格式，且全部 Python 模块统一以**仓库根目录 `config.py`** 作为唯一配置源（含子包的模块由子包内 `config.py` 单源绑定根目录 `config.py`）。

## 1. 统一设计原则

1. **五项公共核心配置（原生支持单服务与多服务多端口）**：
   公共段统一且仅保留 **`WORKSPACE`、`RUNTIME`、`SCENE`、`HOST`、`PORT` / `PORTS`**（附 `MODULE_NAME`、`ENV_PREFIX`、`PROJECT_ROOT` 三项元信息）：
   - 单服务模块直接配置 `PORT`（`PORTS` 可写 `{"web": PORT}` 或留空 `{}`）；
   - 多服务模块（如 `scada`、`fes`、`forecast`、`graph_modeling_platform` 等）在 `PORTS: dict[str, int]` 中集中声明所有子服务端口，子入口通过 `service="<name>"` 自动绑定各自端口；
   - 各模块特有的数据库文件名、算法参数、内置场景清单、业务阈值等统一放在第 3 节专有扩展段，各自处理。
2. **统一三段式目录拼接**：
   ```text
   <WORKSPACE>[/<SCENE>][/<RUNTIME>]
   ```
   - `WORKSPACE` 支持绝对路径或相对 `PROJECT_ROOT` 的相对路径（默认 `"../workspace"`，跨盘符/跨主机零改动）；
   - `RUNTIME` 与 `SCENE` 均允许为空字符串 `""`，为空时自动跳过对应目录层级；
   - 统一使用 `normalize_subpath()` 校验禁止绝对路径与 `..` 路径穿越；所有端口统一经 `normalize_port()` 校验在 `1..65535` 范围内。
3. **统一配置优先级（由高到低）**：
   1. 命令行显式参数：`--workspace`（别名 `--workspace-root` / `--workspace-dir`）、`--runtime`（别名 `--runtime-name`）、`--scene`（别名 `--scene-name` / `--scenario`）、`--host`、`--port` 或显式调用 `configure(..., service=..., ports=...)`；
   2. 环境变量：`{ENV_PREFIX}_WORKSPACE`（兼容 `_WORKSPACE_ROOT`）、`{ENV_PREFIX}_RUNTIME`（兼容 `_RUNTIME_NAME`）、`{ENV_PREFIX}_SCENE`（兼容 `_SCENE_NAME`）、`{ENV_PREFIX}_HOST`、子服务独立端口 `{ENV_PREFIX}_<SERVICE>_PORT` 与主端口 `{ENV_PREFIX}_PORT`；
   3. 本模块 `config.py` 顶部默认常量：`WORKSPACE`、`RUNTIME`、`SCENE`、`HOST`、`PORT`、`PORTS`。
4. **显式空串 vs 未传参区分**：
   - 未传参（`None`）→ 回退环境变量或 `config.py` 默认值；
   - `runtime` / `scene` 显式传入空字符串（如 `--runtime ""`）→ 主动跳过该层目录，不回退默认值；
   - 单独覆盖 `--host` / `--port` 时仅置 `overridden=True`，保持 `path_overridden=False`，避免误屏蔽模块专有路径环境变量。

## 2. 各主要模块共性默认值与多端口对照

| 模块 | `MODULE_NAME` | `ENV_PREFIX` | `WORKSPACE` | `RUNTIME` | `SCENE` | `HOST` | `PORT` / `PORTS`（与各模块实装一致） | 各自专有内容（放在第 3 节扩展区） |
|---|---|---|---|---|---|---|---|---|
| `forecast` | `"forecast"` | `"FORECAST"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `18765` / `{"web": 18765, "mcp": 18766}` | `renewgen.db` / `load.db` / `weather.db`、`devices.db`、`samp_define.db` 候选路径 |
| `scada` | `"scada"` | `"SCDFE"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `8981` / `{"scdfe_d": 8980, "portal": 8981, "mcp": 8982}` | `scada_db_dir`、`get_workspace_config()` 及别名 `WORKSPACE_ROOT` / `RUNTIME_NAME` / `SCENE_NAME` |
| `fes` | `"fes"` | `"FES"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `8877` / `{"scdfe_c": 8877, "scdfe_s": 8878, "scdfe_t": 8879, "command": 8890}` | `fes_db_dir`、`REPO_ROOT`、`get_workspace_root()` / `get_runtime_name()` / `get_scene_name()` |
| `rtdb` | `"rtdb"` | `"RTDB"` | `"../workspace"` | `""` | `""` | `"127.0.0.1"` | `8878` / `{"web": 8877, "sqlite": 8878}` | `normalize_scene()`、`resolve_workspace_root()`、`add_workspace_scene_args()` |
| `agc` | `"agc"` | `"AGC"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `8765` / `{"web": 8765, "mcp": 8766}` | `ScenePaths`（`model_db` / `scada_db` / `agc_db` / `svg_path` / `model_file`）与模型发现 |
| `schedule` | `"schedule"` | `"SCHEDULE"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"0.0.0.0"` | `8000` / `{"web": 8000, "mcp": 8001}` | 5 库路径（`devices.db` / 预测三库 / `schedule.db`）、`get_config_summary()` 与 `sync_env` |
| `formula` | `"formula"` | `"FORMULA"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `8879` / `{"web": 8879, "mcp": 8880}` | `FormulaConfig`、`build_formula_db_path()`、`normalize_relative_db_path()`、`resolve_db_path()` |
| `pas` | `"pas"` | `"PAS"` | `"../workspace"` | `"realtime"` | `"qinling"` | `"127.0.0.1"` | `8091` / `{"web": 8091, "mcp": 8092}` | `TaskConfig`、`AppConfig`、`kernel_root`、`config.example.json` 加载 |
| `samp` | `"samp"` | `"SAMP"` | `"../workspace"` | `""` | `""` | `"127.0.0.1"` | `8877` / `{"web": 8877, "mcp": 8877}` | `samp_dir`、`definition_db_path`（兼容 `SAMP_ROOT_DIR` / `--root-dir`） |
| `simulator` | `"simulator"` | `"SIMULATOR"` | `"../workspace"` | `"simulation"` | `"qinling"` | `"127.0.0.1"` | `18710` / `{"simulator": 18710, "first_service": 18711, "trainee": 18720, "mcp": 18730, "scada104_web": 8878, "scada104_iec104": 2405}` | `SERVICES`、`get_role_data_dir()`、`get_scada104_db_path()`、`extract_workspace_scene_argv()` |
| `power_plan_web` | `"power_plan_web"` | `"POWER_PLAN"` | `"planning_schemes"` | `""` | `"azhongshan"` | `"127.0.0.1"` | `8866` / `{"web": 8866, "mcp": 8867}` | `resolve_scene_workbook()`（`parameters.xlsx`）、`apply_runtime_config()`、`as_dict()` |
| `report` | `"report"` | `"REPORT"` | `"."` | `""` | `"general"` | `"127.0.0.1"` | `18085` / `{"web": 18085}` | `WORKSPACE_SETTINGS`、`SCENE_SETTINGS`、`BUILTIN_SCENES`、`get_data_dir()`、`get_frontend_dir()` |
| `graph_modeling_platform` | `"graph_modeling_platform"` | `"GRAPH_MODEL"` | `"./data"` | `""` | `""` | `"0.0.0.0"` | `5174` / `{"backend": 5174, "frontend": 5173}` | Node ESM（`server/config.mjs`）保持同构五字段+多端口语义，专有 `apiPrefix`/`frontendPrefix` |

## 3. 多服务入口调用范式

同一模块内不同服务入口只需传入各自的 `service` 标识，无需在入口里重复写死 `--host` / `--port`：

```python
# 服务 A（如 portal / web）
parser = argparse.ArgumentParser()
config.add_config_arguments(parser, service="portal")
args = parser.parse_args()
cfg = config.apply_cli_config(args, service="portal")
# 使用 cfg.host 与 cfg.get_port("portal")

# 服务 B（如 mcp / daemon）
parser = argparse.ArgumentParser()
config.add_config_arguments(parser, service="mcp")
args = parser.parse_args()
cfg = config.apply_cli_config(args, service="mcp")
# 使用 cfg.host 与 cfg.get_port("mcp")
```

## 4. 标准 `config.py` 通用模板（可直接复制至任意 Python 模块）

各模块复制后仅需修改第 1 节顶部默认常量，并在第 3 节 `RuntimeConfig(BaseRuntimeConfig)` 中补充本模块专有属性即可（完整实现与 [src/forecast_pipeline/config.py](../src/forecast_pipeline/config.py) 的第 1、2、4 节保持完全一致）：

```python
# ==================== 1. 公共基础配置（各模块仅修改以下默认值） ====================
MODULE_NAME: str = "<module_name>"
ENV_PREFIX: str = "<ENV_PREFIX>"
PROJECT_ROOT: Path = Path(__file__).resolve().parent  # 若位于子包中按实际层级调整 .parents[N]

WORKSPACE: str = "../workspace"
RUNTIME: str = "realtime"  # 无需运行态分层时留空 ""
SCENE: str = "qinling"     # 无需场景分层时留空 ""
HOST: str = "127.0.0.1"
PORT: int = 8000
PORTS: dict[str, int] = {
    "web": 8000,
    # 多服务模块按需追加，例如：
    # "mcp": 8001,
    # "daemon": 8002,
}
```

公共标准段（`normalize_subpath`、`normalize_host`、`normalize_port`、`BaseRuntimeConfig`、`resolve_config`、`get_config`、`get_workspace`、`get_runtime`、`get_scene`、`get_host`、`get_port`、`get_ports`、`get_scene_dir`、`get_sqldb_dir`、`configure`、`reset_config`、`register_config_listener`、`add_config_arguments`、`apply_cli_config`）直接复用 [src/forecast_pipeline/config.py](../src/forecast_pipeline/config.py) 第 2 节与第 4 节原代码即可。
