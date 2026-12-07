"""Small dependency-light multi-target 15-minute forecaster.

The class is intentionally simple and auditable. It provides a strong baseline
for integration and can later be replaced by OpenSTEF, Quartz or a deep model
without changing the input/output contract.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from collections import deque
from math import fsum, isfinite, sqrt
from typing import Mapping

import numpy as np
import pandas as pd

from .schema import WEATHER_COLUMNS, TARGET_COLUMNS, require_columns


def _scalar(value: object, default: float = 0.0) -> float:
    try:
        value = float(value)
    except (TypeError, ValueError):
        return default
    return value if np.isfinite(value) else default


def _polar_weather_features(wind_speed: float, temperature_c: float) -> tuple[float, float, float]:
    """计算南极极地场景下的物理耦合特征：采暖温差、风寒热损与风速三次方。"""
    w = max(0.0, float(wind_speed))
    heating_degree = max(0.0, 18.0 - float(temperature_c))
    wind_chill_load = max(0.0, 10.0 - float(temperature_c)) * sqrt(w)
    wind_power_cube = (min(w, 25.0) ** 3) / 1000.0
    return heating_degree, wind_chill_load, wind_power_cube


def _feature_row(
    timestamp: pd.Timestamp,
    history: pd.DataFrame,
    target: str,
    *,
    position: int | None = None,
    target_values: np.ndarray | None = None,
) -> list[float]:
    """Build one feature vector while allowing callers to reuse index arrays.

    Kept as a scalar reference for feature and recursive-prediction verification.
    """
    if position is None:
        position = int(history.index.searchsorted(timestamp, side="left"))
    row = history.iloc[position] if position < len(history) and history.index[position] == timestamp else history.iloc[max(0, position - 1)]
    if target_values is None:
        target_values = history[target].to_numpy(dtype=float, na_value=np.nan)
    hour = timestamp.hour + timestamp.minute / 60.0
    quarter = timestamp.hour * 4 + timestamp.minute // 15
    wind_val = _scalar(row.get("wind_speed_mps"))
    temp_val = _scalar(row.get("temperature_c"))
    solar_val = max(0.0, _scalar(row.get("solar_radiation_wm2")))
    heating_degree, wind_chill_load, wind_power_cube = _polar_weather_features(wind_val, temp_val)
    values = [
        wind_val,
        temp_val,
        solar_val,
        heating_degree,
        wind_chill_load,
        wind_power_cube,
        np.sin(2 * np.pi * hour / 24),
        np.cos(2 * np.pi * hour / 24),
        np.sin(2 * np.pi * quarter / 96),
        np.cos(2 * np.pi * quarter / 96),
        np.sin(2 * np.pi * timestamp.dayofweek / 7),
        np.cos(2 * np.pi * timestamp.dayofweek / 7),
    ]
    for lag in (1, 2, 4, 96, 672):
        lag_position = position - lag
        values.append(_scalar(target_values[lag_position]) if 0 <= lag_position < len(target_values) else 0.0)
    for window in (4, 16, 96):
        prior = target_values[max(0, position - window):position]
        prior = prior[np.isfinite(prior)]
        values.extend([_scalar(np.mean(prior)) if len(prior) else 0.0, _scalar(np.std(prior, ddof=1)) if len(prior) > 1 else 0.0])
    return values


def _base_features(index: pd.DatetimeIndex, weather: np.ndarray) -> np.ndarray:
    hour = np.asarray(index.hour + index.minute / 60.0)
    quarter = np.asarray(index.hour * 4 + index.minute // 15)
    day = np.asarray(index.dayofweek)
    weather = np.where(np.isfinite(weather), weather, 0.0).copy()
    weather[:, 2] = np.maximum(weather[:, 2], 0.0)
    w_pos = np.maximum(weather[:, 0], 0.0)
    temp = weather[:, 1]
    heating_degree = np.maximum(0.0, 18.0 - temp)
    wind_chill_load = np.maximum(0.0, 10.0 - temp) * np.sqrt(w_pos)
    wind_power_cube = (np.minimum(w_pos, 25.0) ** 3) / 1000.0
    return np.column_stack((weather, heating_degree, wind_chill_load, wind_power_cube,
                            np.sin(2*np.pi*hour/24), np.cos(2*np.pi*hour/24),
                            np.sin(2*np.pi*quarter/96), np.cos(2*np.pi*quarter/96),
                            np.sin(2*np.pi*day/7), np.cos(2*np.pi*day/7)))


def _feature_matrix(data: pd.DataFrame, target: str, base: np.ndarray) -> np.ndarray:
    values = data[target].replace([np.inf, -np.inf], np.nan)
    parts = [np.ones((len(data), 1)), base]
    parts.extend(values.shift(lag).fillna(0).to_numpy()[:, None] for lag in (1, 2, 4, 96, 672))
    # Shift first: the current target must never enter its rolling features.
    prior = values.shift(1)
    for window in (4, 16, 96):
        rolling = prior.rolling(window, min_periods=1)
        parts.extend((rolling.mean().fillna(0).to_numpy()[:, None],
                      rolling.std(ddof=1).fillna(0).to_numpy()[:, None]))
    return np.column_stack(parts)


class _RollingWindow:
    """Finite-only sliding moments with a local origin to limit cancellation."""

    def __init__(self, size: int, values):
        self.size = size
        self.values = deque(float(value) for value in values)
        self.updates = 0
        self._rebuild()

    def _rebuild(self):
        finite = [value for value in self.values if isfinite(value)]
        self.count = len(finite)
        self.origin = finite[0] if finite else 0.0
        shifted = [value - self.origin for value in finite]
        self.total = fsum(shifted)
        self.squares = fsum(value * value for value in shifted)

    def append(self, value):
        if len(self.values) == self.size:
            old = self.values.popleft()
            if isfinite(old):
                shifted = old - self.origin
                self.count -= 1
                self.total -= shifted
                self.squares -= shifted * shifted
        value = float(value)
        self.values.append(value)
        if isfinite(value):
            shifted = value - self.origin
            self.count += 1
            self.total += shifted
            self.squares += shifted * shifted
        self.updates += 1
        # Bound accumulated rounding error, including all-missing transitions.
        if self.updates % 96 == 0 or self.count <= 1:
            self._rebuild()

    def moments(self):
        if not self.count:
            return 0.0, 0.0
        mean = self.origin + self.total / self.count
        if self.count == 1:
            return mean, 0.0
        centered = self.squares - self.total * self.total / self.count
        if centered <= 1e-10 * max(self.squares, 1.0):
            # Nearly constant windows need a direct, stable variance calculation.
            centered = fsum((value - mean) ** 2 for value in self.values if isfinite(value))
        return mean, sqrt(max(0.0, centered) / (self.count - 1))


@dataclass
class Ridge15MinForecaster:
    targets: tuple[str, ...] = TARGET_COLUMNS
    alpha: float = 1.0
    capacity_limits: Mapping[str, float] = field(default_factory=dict)
    coefficients: dict[str, np.ndarray] = field(default_factory=dict)
    feature_count: int = 0

    def fit(self, frame: pd.DataFrame, exog_weather: pd.DataFrame | None = None) -> "Ridge15MinForecaster":
        required = [*WEATHER_COLUMNS, *self.targets]
        require_columns(frame, required, "training data")
        data = frame.copy().sort_index()
        if exog_weather is not None and not exog_weather.empty:
            exog = exog_weather.copy().sort_index()
            exog = exog.reindex(data.index)
            # 对缺失外生预报点位用滞后一阶本地观测补缺，严禁回填同刻实测导致目标泄露
            for col in WEATHER_COLUMNS:
                if col not in exog.columns:
                    exog[col] = np.nan
                exog[col] = pd.to_numeric(exog[col], errors="coerce")
                if exog[col].isna().any():
                    exog[col] = exog[col].fillna(data[col].shift(1)).bfill().ffill()
            weather_arr = exog[list(WEATHER_COLUMNS)].to_numpy(dtype=float)
        else:
            weather_arr = data[list(WEATHER_COLUMNS)].to_numpy(dtype=float)
        base = _base_features(data.index, weather_arr)
        for target in self.targets:
            y = data[target].to_numpy(dtype=float)
            valid = np.isfinite(y)
            if valid.sum() < 32:
                raise ValueError(f"not enough valid rows to train {target}: {valid.sum()}")
            x = _feature_matrix(data, target, base)[valid]
            y = y[valid]
            penalty = self.alpha * np.eye(x.shape[1])
            penalty[0, 0] = 0.0
            self.coefficients[target] = np.linalg.solve(x.T @ x + penalty, x.T @ y)
            self.feature_count = x.shape[1]
        return self

    def to_artifact(self) -> dict[str, object]:
        """将当前已拟合的岭回归权重与约束导出为可落盘的 JSON 字典。"""
        return {
            "targets": list(self.targets),
            "alpha": float(self.alpha),
            "feature_count": int(self.feature_count),
            "capacity_limits": {k: float(v) for k, v in self.capacity_limits.items()},
            "coefficients": {k: np.asarray(v, dtype=float).tolist() for k, v in self.coefficients.items()},
        }

    @classmethod
    def from_artifact(
        cls,
        artifact: Mapping[str, object],
        *,
        targets: tuple[str, ...] | None = None,
        capacity_limits: Mapping[str, float] | None = None,
    ) -> "Ridge15MinForecaster":
        """从已保存的模型 JSON 字典恢复预测器实例，用于免重训直接推理。"""
        raw_coefs = artifact.get("coefficients")
        if not isinstance(raw_coefs, Mapping) or not raw_coefs:
            raise ValueError("模型文件缺少有效权重系数 coefficients")
        expected_feature_count = int(artifact.get("feature_count") or 0)
        resolved_targets = tuple(targets) if targets is not None else tuple(artifact.get("targets") or raw_coefs.keys())
        if not resolved_targets:
            raise ValueError("模型文件未声明有效预测目标 targets")
        parsed_coefs: dict[str, np.ndarray] = {}
        for target in resolved_targets:
            if target not in raw_coefs:
                raise ValueError(f"模型文件缺少目标 {target} 的权重向量")
            vec = np.asarray(raw_coefs[target], dtype=float)
            if vec.ndim != 1 or len(vec) != 24:
                raise ValueError(f"模型目标 {target} 权重维度异常: {vec.shape}，期望 (24,)")
            if expected_feature_count and len(vec) != expected_feature_count:
                raise ValueError(f"模型目标 {target} 权重长度与 feature_count={expected_feature_count} 不一致")
            parsed_coefs[target] = vec
        artifact_limits = artifact.get("capacity_limits") if isinstance(artifact.get("capacity_limits"), Mapping) else {}
        merged_limits = {str(k): float(v) for k, v in artifact_limits.items() if v is not None}
        if capacity_limits:
            merged_limits.update({str(k): float(v) for k, v in capacity_limits.items() if v is not None})
        return cls(
            targets=resolved_targets,
            alpha=float(artifact.get("alpha") or 1.0),
            capacity_limits=merged_limits,
            coefficients=parsed_coefs,
            feature_count=24,
        )

    def predict(self, history: pd.DataFrame, future_weather: pd.DataFrame) -> pd.DataFrame:
        require_columns(history, [*WEATHER_COLUMNS, *self.targets], "history")
        require_columns(future_weather, WEATHER_COLUMNS, "future weather")
        future = future_weather.copy().sort_index()
        # Allocate once instead of growing a DataFrame for every forecast step.
        index = history.index.union(future.index).sort_values()
        columns = list(dict.fromkeys((*WEATHER_COLUMNS, *self.targets)))
        state = history.reindex(index)[columns].to_numpy(dtype=float, copy=True)
        offsets = {name: i for i, name in enumerate(columns)}
        base = _base_features(future.index, future[list(WEATHER_COLUMNS)].to_numpy(dtype=float))
        predictions = np.empty((len(future), len(self.targets)))
        positions = index.get_indexer(future.index)
        first_position = int(positions[0]) if len(positions) else 0
        windows = {
            target: [_RollingWindow(size, state[max(0, first_position-size):first_position, offsets[target]])
                     for size in (4, 16, 96)]
            for target in self.targets
        }
        previous_position = first_position
        for step, position in enumerate(positions):
            for prior_row in state[previous_position:position]:
                for target in self.targets:
                    for window in windows[target]:
                        window.append(prior_row[offsets[target]])
            previous_position = position
            state[position, :3] = base[step, :3]
            for target_index, target in enumerate(self.targets):
                values = state[:, offsets[target]]
                w_now = np.where(np.isfinite(state[position, :3]), state[position, :3], 0.0)
                w_now[2] = max(0.0, w_now[2])
                polar = _polar_weather_features(w_now[0], w_now[1])
                row = [*w_now, *polar, *base[step, 6:]]
                row.extend(_scalar(values[position-lag]) if position >= lag else 0.0 for lag in (1, 2, 4, 96, 672))
                for window in windows[target]:
                    row.extend(window.moments())
                vector = np.asarray([1.0, *row])
                value = float(vector @ self.coefficients[target])
                if target.endswith("_power_kw") or target in {"load_kw", "wind_speed_mps", "solar_radiation_wm2"}:
                    value = max(0.0, value)
                limit = _scalar(self.capacity_limits.get(target), 0.0)
                if limit > 0 and (target.endswith("_power_kw") or target == "load_kw"):
                    value = min(limit, value)
                state[position, offsets[target]] = value
                predictions[step, target_index] = value
        return pd.DataFrame(predictions, index=future.index, columns=self.targets)


def polar_season_phase(index: pd.DatetimeIndex) -> str:
    """根据南极秦岭站（约 74.9°S）时间序列年积日判定极地季相：polar_day / transition / polar_night。"""
    if len(index) == 0:
        return "transition"
    doy = np.asarray(index.dayofyear, dtype=float)
    median_doy = float(np.median(doy))
    # 南半球夏至约 12 月 21 日（doy≈355）对应 +1，冬至约 6 月 21 日（doy≈172）对应 -1
    south_solar_index = float(np.cos(2.0 * np.pi * (median_doy + 10.0) / 365.25))
    if south_solar_index >= 0.65:
        return "polar_day"
    if south_solar_index <= -0.65:
        return "polar_night"
    return "transition"


def _seasonal_features(index: pd.DatetimeIndex) -> np.ndarray:
    """生成 3 维跨季节与极昼/极夜太阳赤纬特征：(doy_sin, doy_cos, south_solar_declination_norm)。"""
    doy = np.asarray(index.dayofyear, dtype=float)
    rad = 2.0 * np.pi * doy / 365.25
    south_decl = np.cos(2.0 * np.pi * (doy + 10.0) / 365.25)
    return np.column_stack((np.sin(rad), np.cos(rad), south_decl))


def _gbdt_feature_matrix(data: pd.DataFrame, target: str, base: np.ndarray, seasonal: np.ndarray) -> np.ndarray:
    """构造 27 维跨季非线性特征矩阵（供 GBDT 训练使用，无目标泄露）。"""
    values = data[target].replace([np.inf, -np.inf], np.nan)
    solar = np.maximum(base[:, 2], 0.0)
    south_decl = seasonal[:, 2]
    clear_sky_ref = np.maximum(25.0, 450.0 * np.maximum(0.05, 0.5 + 0.5 * south_decl))
    clear_sky_ratio = np.clip(solar / clear_sky_ref, 0.0, 2.5)[:, None]
    parts = [base, seasonal, clear_sky_ratio]
    parts.extend(values.shift(lag).fillna(0.0).to_numpy(dtype=float)[:, None] for lag in (1, 2, 4, 96, 672))
    prior = values.shift(1)
    for window in (4, 16, 96):
        rolling = prior.rolling(window, min_periods=1)
        parts.extend((
            rolling.mean().fillna(0.0).to_numpy(dtype=float)[:, None],
            rolling.std(ddof=1).fillna(0.0).to_numpy(dtype=float)[:, None],
        ))
    return np.column_stack(parts)


class _PureNumpyGBDTRegressor:
    """零重依赖、纯 numpy 实现的轻量 CART 梯度提升回归树，支持明文 JSON 完整落盘与免重训还原。"""

    def __init__(
        self,
        *,
        n_estimators: int = 24,
        learning_rate: float = 0.12,
        max_depth: int = 3,
        min_samples_leaf: int = 8,
        l2_reg: float = 2.0,
        max_bins: int = 16,
    ) -> None:
        self.n_estimators = int(n_estimators)
        self.learning_rate = float(learning_rate)
        self.max_depth = int(max_depth)
        self.min_samples_leaf = max(2, int(min_samples_leaf))
        self.l2_reg = float(l2_reg)
        self.max_bins = max(4, int(max_bins))
        self.base_score: float = 0.0
        self.trees: list[dict[str, object]] = []
        self.engine: str = "numpy_gbdt"

    def _build_tree(
        self,
        x: np.ndarray,
        residual: np.ndarray,
        indices: np.ndarray,
        depth: int,
        thresholds: list[np.ndarray],
    ) -> dict[str, object]:
        n = int(len(indices))
        grad_sum = float(np.sum(residual[indices]))
        leaf_val = grad_sum / (n + self.l2_reg)
        if depth >= self.max_depth or n < 2 * self.min_samples_leaf:
            return {"v": round(leaf_val, 6)}

        parent_score = (grad_sum * grad_sum) / (n + self.l2_reg)
        best_gain = 1e-7
        best_feat = -1
        best_thr = 0.0
        sub_x = x[indices]
        sub_g = residual[indices]

        for feat_idx, cand in enumerate(thresholds):
            if cand.size == 0:
                continue
            col = sub_x[:, feat_idx]
            # 向量化比较所有候选分箱阈值
            left_mask = col[:, None] <= cand[None, :]
            left_cnt = left_mask.sum(axis=0)
            right_cnt = n - left_cnt
            valid_bins = (left_cnt >= self.min_samples_leaf) & (right_cnt >= self.min_samples_leaf)
            if not np.any(valid_bins):
                continue
            left_sum = left_mask.T @ sub_g
            right_sum = grad_sum - left_sum
            gains = (
                (left_sum * left_sum) / (left_cnt + self.l2_reg)
                + (right_sum * right_sum) / (right_cnt + self.l2_reg)
                - parent_score
            )
            gains = np.where(valid_bins, gains, -1.0)
            local_best = int(np.argmax(gains))
            if float(gains[local_best]) > best_gain:
                best_gain = float(gains[local_best])
                best_feat = feat_idx
                best_thr = float(cand[local_best])

        if best_feat < 0:
            return {"v": round(leaf_val, 6)}

        left_idx = indices[sub_x[:, best_feat] <= best_thr]
        right_idx = indices[sub_x[:, best_feat] > best_thr]
        if len(left_idx) < self.min_samples_leaf or len(right_idx) < self.min_samples_leaf:
            return {"v": round(leaf_val, 6)}
        return {
            "f": int(best_feat),
            "t": round(best_thr, 6),
            "l": self._build_tree(x, residual, left_idx, depth + 1, thresholds),
            "r": self._build_tree(x, residual, right_idx, depth + 1, thresholds),
        }

    @staticmethod
    def _predict_tree_batch(node: Mapping[str, object], x: np.ndarray) -> np.ndarray:
        if "v" in node:
            return np.full(len(x), float(node["v"]), dtype=float)
        feat = int(node["f"])
        thr = float(node["t"])
        mask = x[:, feat] <= thr
        out = np.empty(len(x), dtype=float)
        if np.any(mask):
            out[mask] = _PureNumpyGBDTRegressor._predict_tree_batch(node["l"], x[mask])  # type: ignore[arg-type]
        if np.any(~mask):
            out[~mask] = _PureNumpyGBDTRegressor._predict_tree_batch(node["r"], x[~mask])  # type: ignore[arg-type]
        return out

    @staticmethod
    def _predict_tree_one(node: Mapping[str, object], row: np.ndarray) -> float:
        cur = node
        while "v" not in cur:
            if row[int(cur["f"])] <= float(cur["t"]):
                cur = cur["l"]  # type: ignore[assignment]
            else:
                cur = cur["r"]  # type: ignore[assignment]
        return float(cur["v"])

    @staticmethod
    def _convert_lgbm_node(node: Mapping[str, object]) -> dict[str, object]:
        """将 LightGBM dump_model 的树节点统一转换为本引擎 JSON 节点结构，实现跨环境免依赖加载。"""
        if "leaf_value" in node:
            return {"v": round(float(node["leaf_value"]), 6)}
        return {
            "f": int(node["split_feature"]),
            "t": round(float(node["threshold"]), 6),
            "l": _PureNumpyGBDTRegressor._convert_lgbm_node(node["left_child"]),  # type: ignore[arg-type]
            "r": _PureNumpyGBDTRegressor._convert_lgbm_node(node["right_child"]),  # type: ignore[arg-type]
        }

    def fit(self, x: np.ndarray, y: np.ndarray) -> "_PureNumpyGBDTRegressor":
        x_arr = np.asarray(x, dtype=float)
        y_arr = np.asarray(y, dtype=float)
        # 优先检测环境是否安装了原生 lightgbm；若已安装则调用原生引擎并将树结构转成统一明文 JSON
        try:
            import lightgbm as lgb  # type: ignore[import-not-found]

            reg = lgb.LGBMRegressor(
                n_estimators=self.n_estimators,
                learning_rate=self.learning_rate,
                max_depth=self.max_depth,
                num_leaves=max(4, min(2 ** self.max_depth, 15)),
                min_child_samples=self.min_samples_leaf,
                reg_lambda=self.l2_reg,
                random_state=42,
                verbose=-1,
                n_jobs=1,
            )
            reg.fit(x_arr, y_arr)
            dump = reg.booster_.dump_model()
            self.base_score = 0.0
            self.learning_rate = 1.0  # LightGBM dump 的 leaf_value 已乘学习率并吸收 init_score
            self.trees = [self._convert_lgbm_node(t["tree_structure"]) for t in dump.get("tree_info", [])]
            self.engine = "lightgbm"
            return self
        except ImportError:
            pass
        except Exception as exc:
            from .runtime_log import get_runtime_logger
            rlog = get_runtime_logger()
            if rlog is not None:
                rlog.log_throttled("model:lightgbm_fallback", "WARNING", "model", "lightgbm_fit_failed", "LightGBM 训练失败，已降级为纯 NumPy GBDT", cooldown_sec=300.0, exc=exc)

        # 纯 numpy 零依赖梯度提升回归树
        self.engine = "numpy_gbdt"
        self.base_score = float(np.mean(y_arr))
        pred = np.full(len(y_arr), self.base_score, dtype=float)
        q_grid = np.linspace(1.0 / self.max_bins, 1.0 - 1.0 / self.max_bins, self.max_bins - 1)
        thresholds: list[np.ndarray] = []
        for j in range(x_arr.shape[1]):
            col = x_arr[:, j]
            if float(np.ptp(col)) <= 1e-12:
                thresholds.append(np.empty(0, dtype=float))
            else:
                thresholds.append(np.unique(np.quantile(col, q_grid)))

        all_idx = np.arange(len(y_arr), dtype=int)
        self.trees = []
        for _ in range(self.n_estimators):
            residual = y_arr - pred
            if float(np.std(residual)) <= 1e-9:
                break
            tree = self._build_tree(x_arr, residual, all_idx, 0, thresholds)
            if "v" in tree and abs(float(tree["v"])) <= 1e-9:
                break
            self.trees.append(tree)
            pred += self.learning_rate * self._predict_tree_batch(tree, x_arr)
        return self

    def predict_one(self, row: np.ndarray) -> float:
        total = self.base_score
        lr = self.learning_rate
        for tree in self.trees:
            total += lr * self._predict_tree_one(tree, row)
        return float(total)

    def predict(self, x: np.ndarray) -> np.ndarray:
        x_arr = np.asarray(x, dtype=float)
        out = np.full(len(x_arr), self.base_score, dtype=float)
        for tree in self.trees:
            out += self.learning_rate * self._predict_tree_batch(tree, x_arr)
        return out

    def to_dict(self) -> dict[str, object]:
        return {
            "engine": self.engine,
            "base_score": float(self.base_score),
            "learning_rate": float(self.learning_rate),
            "max_depth": int(self.max_depth),
            "n_estimators": len(self.trees),
            "trees": self.trees,
        }

    @classmethod
    def from_dict(cls, payload: Mapping[str, object]) -> "_PureNumpyGBDTRegressor":
        trees = payload.get("trees")
        if not isinstance(trees, list):
            raise ValueError("GBDT 模型文件缺少有效 trees 列表")
        inst = cls(
            n_estimators=len(trees),
            learning_rate=float(payload.get("learning_rate", 0.12)),
            max_depth=int(payload.get("max_depth", 3)),
        )
        inst.base_score = float(payload.get("base_score", 0.0))
        inst.trees = [dict(t) for t in trees]
        inst.engine = str(payload.get("engine") or "numpy_gbdt")
        return inst


@dataclass
class GBDT15MinForecaster:
    """梯度提升树（GBDT）15 分钟多目标预测器，内置 27 维极昼/极夜跨季特征，契约与 Ridge15MinForecaster 完全一致。"""

    targets: tuple[str, ...] = TARGET_COLUMNS
    n_estimators: int = 24
    learning_rate: float = 0.12
    max_depth: int = 3
    min_samples_leaf: int = 8
    l2_reg: float = 2.0
    capacity_limits: Mapping[str, float] = field(default_factory=dict)
    models: dict[str, _PureNumpyGBDTRegressor] = field(default_factory=dict)
    feature_count: int = 27
    season_phase: str = "transition"
    engine: str = "numpy_gbdt"

    def fit(self, frame: pd.DataFrame, exog_weather: pd.DataFrame | None = None) -> "GBDT15MinForecaster":
        required = [*WEATHER_COLUMNS, *self.targets]
        require_columns(frame, required, "training data")
        data = frame.copy().sort_index()
        if exog_weather is not None and not exog_weather.empty:
            exog = exog_weather.copy().sort_index().reindex(data.index)
            for col in WEATHER_COLUMNS:
                if col not in exog.columns:
                    exog[col] = np.nan
                exog[col] = pd.to_numeric(exog[col], errors="coerce")
                if exog[col].isna().any():
                    exog[col] = exog[col].fillna(data[col].shift(1)).bfill().ffill()
            weather_arr = exog[list(WEATHER_COLUMNS)].to_numpy(dtype=float)
        else:
            weather_arr = data[list(WEATHER_COLUMNS)].to_numpy(dtype=float)

        base = _base_features(data.index, weather_arr)
        seasonal = _seasonal_features(data.index)
        self.season_phase = polar_season_phase(data.index)

        for target in self.targets:
            y = data[target].to_numpy(dtype=float)
            valid = np.isfinite(y)
            if valid.sum() < 32:
                raise ValueError(f"not enough valid rows to train {target}: {valid.sum()}")
            x = _gbdt_feature_matrix(data, target, base, seasonal)[valid]
            y_valid = y[valid]
            reg = _PureNumpyGBDTRegressor(
                n_estimators=self.n_estimators,
                learning_rate=self.learning_rate,
                max_depth=self.max_depth,
                min_samples_leaf=min(self.min_samples_leaf, max(3, int(len(y_valid) // 16))),
                l2_reg=self.l2_reg,
            ).fit(x, y_valid)
            self.models[target] = reg
            self.feature_count = int(x.shape[1])
            self.engine = reg.engine
        return self

    def to_artifact(self) -> dict[str, object]:
        """将全部目标的 GBDT 树模型与极地季相元数据导出为明文 JSON 字典。"""
        return {
            "forecaster_class": "gbdt_tree",
            "engine": self.engine,
            "polar_season_phase": self.season_phase,
            "targets": list(self.targets),
            "feature_count": int(self.feature_count),
            "hyperparams": {
                "n_estimators": int(self.n_estimators),
                "learning_rate": float(self.learning_rate),
                "max_depth": int(self.max_depth),
                "min_samples_leaf": int(self.min_samples_leaf),
                "l2_reg": float(self.l2_reg),
            },
            "capacity_limits": {k: float(v) for k, v in self.capacity_limits.items()},
            "gbdt_models": {k: m.to_dict() for k, m in self.models.items()},
        }

    @classmethod
    def from_artifact(
        cls,
        artifact: Mapping[str, object],
        *,
        targets: tuple[str, ...] | None = None,
        capacity_limits: Mapping[str, float] | None = None,
    ) -> "GBDT15MinForecaster":
        raw_models = artifact.get("gbdt_models")
        if not isinstance(raw_models, Mapping) or not raw_models:
            raise ValueError("GBDT 模型文件缺少有效 gbdt_models")
        resolved_targets = tuple(targets) if targets is not None else tuple(artifact.get("targets") or raw_models.keys())
        parsed_models: dict[str, _PureNumpyGBDTRegressor] = {}
        for target in resolved_targets:
            if target not in raw_models or not isinstance(raw_models[target], Mapping):
                raise ValueError(f"GBDT 模型文件缺少目标 {target} 的树集合")
            parsed_models[target] = _PureNumpyGBDTRegressor.from_dict(raw_models[target])
        artifact_limits = artifact.get("capacity_limits") if isinstance(artifact.get("capacity_limits"), Mapping) else {}
        merged_limits = {str(k): float(v) for k, v in artifact_limits.items() if v is not None}
        if capacity_limits:
            merged_limits.update({str(k): float(v) for k, v in capacity_limits.items() if v is not None})
        hp = artifact.get("hyperparams") if isinstance(artifact.get("hyperparams"), Mapping) else {}
        return cls(
            targets=resolved_targets,
            n_estimators=int(hp.get("n_estimators", 24)),
            learning_rate=float(hp.get("learning_rate", 0.12)),
            max_depth=int(hp.get("max_depth", 3)),
            min_samples_leaf=int(hp.get("min_samples_leaf", 8)),
            l2_reg=float(hp.get("l2_reg", 2.0)),
            capacity_limits=merged_limits,
            models=parsed_models,
            feature_count=int(artifact.get("feature_count") or 27),
            season_phase=str(artifact.get("polar_season_phase") or "transition"),
            engine=str(artifact.get("engine") or "numpy_gbdt"),
        )

    def predict(self, history: pd.DataFrame, future_weather: pd.DataFrame) -> pd.DataFrame:
        require_columns(history, [*WEATHER_COLUMNS, *self.targets], "history")
        require_columns(future_weather, WEATHER_COLUMNS, "future weather")
        future = future_weather.copy().sort_index()
        index = history.index.union(future.index).sort_values()
        columns = list(dict.fromkeys((*WEATHER_COLUMNS, *self.targets)))
        state = history.reindex(index)[columns].to_numpy(dtype=float, copy=True)
        offsets = {name: i for i, name in enumerate(columns)}
        weather_future = future[list(WEATHER_COLUMNS)].to_numpy(dtype=float)
        base = _base_features(future.index, weather_future)
        seasonal = _seasonal_features(future.index)
        has_valid_solar_sensor = bool(len(base) > 0 and float(np.nanmax(base[:, 2])) > 15.0)

        predictions = np.empty((len(future), len(self.targets)), dtype=float)
        positions = index.get_indexer(future.index)
        first_position = int(positions[0]) if len(positions) else 0
        windows = {
            target: [_RollingWindow(size, state[max(0, first_position - size):first_position, offsets[target]])
                     for size in (4, 16, 96)]
            for target in self.targets
        }
        previous_position = first_position
        for step, position in enumerate(positions):
            for prior_row in state[previous_position:position]:
                for target in self.targets:
                    for window in windows[target]:
                        window.append(prior_row[offsets[target]])
            previous_position = position
            state[position, :3] = base[step, :3]
            w_now = np.where(np.isfinite(state[position, :3]), state[position, :3], 0.0)
            w_now[2] = max(0.0, w_now[2])
            polar = _polar_weather_features(w_now[0], w_now[1])
            south_decl = float(seasonal[step, 2])
            clear_sky_ref = max(25.0, 450.0 * max(0.05, 0.5 + 0.5 * south_decl))
            clear_sky_ratio = min(2.5, max(0.0, w_now[2] / clear_sky_ref))

            for target_index, target in enumerate(self.targets):
                values = state[:, offsets[target]]
                row = [*w_now, *polar, *base[step, 6:], *seasonal[step], clear_sky_ratio]
                row.extend(_scalar(values[position - lag]) if position >= lag else 0.0 for lag in (1, 2, 4, 96, 672))
                for window in windows[target]:
                    row.extend(window.moments())
                vec = np.asarray(row, dtype=float)
                value = self.models[target].predict_one(vec)
                if target.endswith("_power_kw") or target in {"load_kw", "wind_speed_mps", "solar_radiation_wm2"}:
                    value = max(0.0, value)
                if target == "pv_power_kw" and has_valid_solar_sensor and w_now[2] <= 2.0:
                    value = 0.0
                limit = _scalar(self.capacity_limits.get(target), 0.0)
                if limit > 0 and (target.endswith("_power_kw") or target == "load_kw"):
                    value = min(limit, value)
                state[position, offsets[target]] = value
                predictions[step, target_index] = value
        return pd.DataFrame(predictions, index=future.index, columns=self.targets)
