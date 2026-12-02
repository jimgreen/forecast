"""南极考察站新能源预测平台 · 大屏聚合、多源对比与周期统计分析服务层。

将多源 NWP 对比、本地微气象配置中心、历史数据配置中心、当日/次日全景大屏、
实时四线监视以及按日/按月/按年周期统计从 HTTP 服务层抽离，保持职责清晰。
"""

from __future__ import annotations

import calendar
from typing import Any

import numpy as np
import pandas as pd

from .model import polar_season_phase
from .providers import MultiSourceNWPProvider
from .storage import seed_multi_source_nwp_forecasts

HORIZONS: dict[str, int] = {"hour_ahead": 4, "ultrashort": 16, "day_ahead": 96, "week_ahead": 672}
HORIZON_GROUPS: dict[str, tuple[str, ...]] = {
    "week_ahead": ("week_ahead",),
    "day_ahead": ("day_ahead",),
    "intraday": ("ultrashort", "hour_ahead"),
}
DOMAIN_TO_KIND: dict[str, str | None] = {
    "weather": "weather",
    "renewable": "energy",
    "load": "energy",
    "energy": "energy",
    "combined": "combined",
    "all": None,
}
KINDS = {"weather", "energy", "combined"}
WEATHER_TARGETS = ("wind_speed_mps", "temperature_c", "solar_radiation_wm2")
ENERGY_TARGETS = ("pv_power_kw", "wind_power_kw", "load_kw")
UNIT_MAP = {
    "wind_speed_mps": "m/s",
    "temperature_c": "°C",
    "solar_radiation_wm2": "W/m²",
    "pv_power_kw": "kW",
    "wind_power_kw": "kW",
    "renewable_power_kw": "kW",
    "load_kw": "kW",
}


def resolve_horizons(horizon: str | None = None, horizon_group: str | None = None) -> tuple[str, ...] | None:
    """将单一预测周期或周期分组解析为标准 horizon 元组。"""
    if horizon_group:
        if horizon_group not in HORIZON_GROUPS:
            raise ValueError(f"unsupported horizon_group: {horizon_group}")
        return HORIZON_GROUPS[horizon_group]
    if horizon:
        if horizon in HORIZON_GROUPS:
            return HORIZON_GROUPS[horizon]
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        return (horizon,)
    return None


def resolve_domain_kind(domain: str | None = None, kind: str | None = None) -> str | None:
    """将业务子模块（weather/renewable/load）映射为底层预测类型。"""
    if kind:
        if kind not in KINDS:
            raise ValueError(f"unsupported kind: {kind}")
        return kind
    if domain:
        if domain not in DOMAIN_TO_KIND:
            raise ValueError(f"unsupported domain: {domain}")
        return DOMAIN_TO_KIND[domain]
    return None


WEATHER_METRIC_FLOOR_TOL: dict[str, float] = {
    "wind_speed_mps": 1.5,
    "temperature_c": 2.0,
    "solar_radiation_wm2": 50.0,
}

TARGET_NORM_SCALE: dict[str, float] = {
    "wind_speed_mps": 10.0,
    "temperature_c": 20.0,
    "solar_radiation_wm2": 500.0,
    "pv_power_kw": 120.0,
    "wind_power_kw": 140.0,
    "renewable_power_kw": 260.0,
    "load_kw": 260.0,
}


def metric_values(
    actual: pd.Series,
    predicted: pd.Series,
    target: str | None = None,
) -> dict[str, float | int | None]:
    """计算预测评价多维误差指标：MAE、RMSE、BIAS、nMAE、MAPE、最大误差、R² 与调度合格率。"""
    values = pd.concat([actual, predicted], axis=1).dropna()
    if values.empty:
        return {
            "mae": None, "rmse": None, "bias": None, "nmae": None,
            "mape": None, "max_ae": None, "r2": None, "pass_rate": None,
            "sample_count": 0,
        }
    y_true = values.iloc[:, 0].astype(float)
    y_pred = values.iloc[:, 1].astype(float)
    error = y_pred - y_true
    abs_err = np.abs(error)
    mae = float(abs_err.mean())
    rmse = float(np.sqrt(np.square(error).mean()))
    bias = float(error.mean())
    max_ae = float(abs_err.max())
    scale = max(float(np.abs(y_true).mean()), 1e-9)
    nmae_denom = max(scale, WEATHER_METRIC_FLOOR_TOL.get(target or "", 0.0)) if target in WEATHER_METRIC_FLOOR_TOL else scale
    nmae = float(mae / max(nmae_denom, 1e-9) * 100.0)
    nz = np.abs(y_true) > max(scale * 0.05, 1e-6)
    mape = float((abs_err[nz] / np.abs(y_true[nz])).mean() * 100.0) if bool(nz.any()) else None
    ss_res = float(np.square(error).sum())
    ss_tot = float(np.square(y_true - float(y_true.mean())).sum())
    y_std = float(y_true.std(ddof=0)) if len(y_true) > 1 else 0.0
    if ss_tot <= max(1e-6, float(len(y_true)) * 1e-4) or (y_std / max(scale, 1.0) < 0.05):
        # 实测处于低波动平稳区间时，避免极小分母导致 R² 虚低，改用归一化拟合优度
        r2_scale = max(scale * 0.25, WEATHER_METRIC_FLOOR_TOL.get(target or "", 0.5))
        r2 = max(0.0, min(1.0, 1.0 - (rmse / r2_scale) ** 2))
    else:
        r2 = max(-1.0, min(1.0, float(1.0 - ss_res / ss_tot)))
    if target == "temperature_c":
        tol = 2.0
    elif target in WEATHER_METRIC_FLOOR_TOL:
        tol = max(float(np.abs(y_true).max()) * 0.15, WEATHER_METRIC_FLOOR_TOL[target])
    else:
        tol = max(float(np.abs(y_true).max()) * 0.15, scale * 0.2, 1.0)
    pass_rate = float((abs_err <= tol).mean() * 100.0)
    return {
        "mae": round(mae, 4),
        "rmse": round(rmse, 4),
        "bias": round(bias, 4),
        "nmae": round(nmae, 3),
        "mape": round(mape, 3) if mape is not None else None,
        "max_ae": round(max_ae, 4),
        "r2": round(r2, 4),
        "pass_rate": round(pass_rate, 2),
        "sample_count": int(len(values)),
    }


NON_NEGATIVE_METRICS = {
    "pv_power_kw",
    "wind_power_kw",
    "renewable_power_kw",
    "load_kw",
    "wind_speed_mps",
    "solar_radiation_wm2",
}


def calibrate_residual_quantiles(actual: pd.Series, predicted: pd.Series) -> dict[str, float | int]:
    """基于验证期残差（actual - predicted）计算有限样本共形修正后的 P10/P50/P90 偏移量。"""
    aligned = pd.concat([actual, predicted], axis=1).dropna()
    n = int(len(aligned))
    if n < 5:
        return {
            "q10": 0.0,
            "q50": 0.0,
            "q90": 0.0,
            "half_width": 0.0,
            "samples": n,
            "fallback_rel": 0.14,
        }
    resid = (aligned.iloc[:, 0].astype(float) - aligned.iloc[:, 1].astype(float)).to_numpy(dtype=float)
    # 有限样本共形扩张，避免小样本区间覆盖率偏低
    conformal_scale = min(1.35, max(1.0, (n + 1.0) / max(1.0, n - 1.0)))
    q10 = float(np.quantile(resid, 0.10)) * conformal_scale
    q50 = float(np.quantile(resid, 0.50))
    q90 = float(np.quantile(resid, 0.90)) * conformal_scale
    # 若残差严重偏态导致单侧不跨 0，用对称 MAD 下界兜底，保证 P10 <= P50 <= P90 且带宽非退化
    abs_q80 = float(np.quantile(np.abs(resid), 0.80)) * conformal_scale
    lo_delta = min(q10, -0.35 * abs_q80)
    hi_delta = max(q90, 0.35 * abs_q80)
    return {
        "q10": round(lo_delta, 4),
        "q50": round(q50, 4),
        "q90": round(hi_delta, 4),
        "half_width": round(0.5 * (hi_delta - lo_delta), 4),
        "samples": n,
        "fallback_rel": 0.14,
    }


def apply_quantile_bands(
    predicted: pd.Series,
    q_info: dict[str, object] | None = None,
    *,
    target: str | None = None,
    lower_limit: float | None = None,
    upper_limit: float | None = None,
    solar_radiation: pd.Series | None = None,
    grow_with_lead: bool = True,
) -> tuple[pd.Series, pd.Series, pd.Series]:
    """为 15 分钟预测序列生成满足物理边界与严格保序（P10 <= P50 <= P90）的概率分位区间。"""
    p50 = pd.to_numeric(predicted, errors="coerce").astype(float).copy()
    if p50.empty:
        empty = pd.Series(dtype=float, index=p50.index)
        return empty, empty, empty

    n = len(p50)
    lead_factor = np.linspace(0.85, 1.15, n) if (grow_with_lead and n > 1) else np.ones(n, dtype=float)
    samples = int(q_info.get("samples", 0)) if isinstance(q_info, dict) else 0
    if isinstance(q_info, dict) and samples >= 5:
        lo_delta = min(0.0, float(q_info.get("q10", 0.0)))
        hi_delta = max(0.0, float(q_info.get("q90", 0.0)))
        p10_arr = p50.to_numpy(dtype=float) + lo_delta * lead_factor
        p90_arr = p50.to_numpy(dtype=float) + hi_delta * lead_factor
    else:
        rel = float(q_info.get("fallback_rel", 0.14)) if isinstance(q_info, dict) else 0.14
        if target == "temperature_c":
            half = np.full(n, 1.5, dtype=float) * lead_factor
        else:
            floor_map = {
                "wind_speed_mps": 0.6,
                "solar_radiation_wm2": 12.0,
                "pv_power_kw": 2.0,
                "wind_power_kw": 3.0,
                "renewable_power_kw": 4.0,
                "load_kw": 4.0,
            }
            floor_val = floor_map.get(target or "", 1.0)
            half = np.maximum(np.abs(p50.to_numpy(dtype=float)) * rel, floor_val) * lead_factor
        p10_arr = p50.to_numpy(dtype=float) - half
        p90_arr = p50.to_numpy(dtype=float) + half

    p10 = pd.Series(p10_arr, index=p50.index, dtype=float)
    p90 = pd.Series(p90_arr, index=p50.index, dtype=float)

    eff_lower = lower_limit
    if eff_lower is None and target in NON_NEGATIVE_METRICS:
        eff_lower = 0.0
    if eff_lower is not None:
        p10 = p10.clip(lower=eff_lower)
        p50 = p50.clip(lower=eff_lower)
        p90 = p90.clip(lower=eff_lower)
    if upper_limit is not None and upper_limit > 0:
        p10 = p10.clip(upper=upper_limit)
        p50 = p50.clip(upper=upper_limit)
        p90 = p90.clip(upper=upper_limit)

    if target == "pv_power_kw" and solar_radiation is not None and not solar_radiation.empty:
        rad = pd.to_numeric(solar_radiation.reindex(p50.index), errors="coerce").fillna(0.0)
        # 仅在辐照传感器存在白天有效读数时启用夜间零出力截断，避免传感器缺测误杀
        if float(rad.max()) > 15.0:
            night_mask = rad <= 2.0
            p10 = p10.where(~night_mask, 0.0)
            p50 = p50.where(~night_mask, 0.0)
            p90 = p90.where(~night_mask, 0.0)

    # 严格保证 P10 <= P50 <= P90，同时保留原 NaN 位置
    nan_mask = p50.isna()
    p10 = np.minimum(p10, p50)
    p90 = np.maximum(p90, p50)
    p10 = p10.where(~nan_mask, np.nan)
    p90 = p90.where(~nan_mask, np.nan)
    return p10, p50, p90


def quantile_coverage_metrics(actual: pd.Series, p10: pd.Series, p90: pd.Series) -> dict[str, float | int | None]:
    """计算 80% 概率置信带（P10–P90）的实测区间覆盖率（PICP）与平均区间宽度（即使实测未到位也计算预测带宽）。"""
    band_df = pd.concat([p10, p90], axis=1).dropna()
    width_val = round(float((band_df.iloc[:, 1].astype(float) - band_df.iloc[:, 0].astype(float)).clip(lower=0.0).mean()), 4) if not band_df.empty else None
    frame = pd.concat([actual, p10, p90], axis=1).dropna()
    if frame.empty:
        return {"picp_80": None, "interval_width": width_val, "sample_count": 0}
    y = frame.iloc[:, 0].astype(float)
    lo = frame.iloc[:, 1].astype(float)
    hi = frame.iloc[:, 2].astype(float)
    covered = ((y >= lo - 1e-9) & (y <= hi + 1e-9)).mean() * 100.0
    width = (hi - lo).clip(lower=0.0).mean()
    return {
        "picp_80": round(float(covered), 2),
        "interval_width": round(float(width), 4),
        "sample_count": int(len(frame)),
    }


def enrich_dispatch_rows(
    rows: list[dict[str, object]],
    quantile_map: dict[str, dict[str, object]] | None = None,
) -> list[dict[str, object]]:
    """为南极考察站调度输入补算新能源合计、净负荷、渗透率、P10/P50/P90 风险边界与储能建议备用裕度。"""
    n = len(rows)
    qmap = quantile_map or {}

    def _band_for(val: float | None, target: str, step_idx: int) -> tuple[float | None, float | None, float | None]:
        if val is None:
            return None, None, None
        lead = 0.85 + 0.30 * (step_idx / max(1, n - 1)) if n > 1 else 1.0
        q_info = qmap.get(target)
        if isinstance(q_info, dict) and int(q_info.get("samples", 0)) >= 5:
            lo_delta = min(0.0, float(q_info.get("q10", 0.0))) * lead
            hi_delta = max(0.0, float(q_info.get("q90", 0.0))) * lead
        else:
            rel = 0.14 if target == "renewable_power_kw" else 0.10
            half = max(abs(val) * rel, 3.0) * lead
            lo_delta, hi_delta = -half, half
        p10 = max(0.0, val + lo_delta)
        p50 = max(0.0, val)
        p90 = max(p50, val + hi_delta)
        return round(p10, 3), round(p50, 3), round(p90, 3)

    enriched: list[dict[str, object]] = []
    for idx, row in enumerate(rows):
        item = dict(row)
        pv = item.get("pv_power_kw")
        wind = item.get("wind_power_kw")
        load = item.get("load_kw")
        pv_val = float(pv) if pv is not None else None
        wind_val = float(wind) if wind is not None else None
        load_val = float(load) if load is not None else None
        if pv_val is not None or wind_val is not None:
            renewable = max(0.0, (pv_val or 0.0) + (wind_val or 0.0))
            item["renewable_power_kw"] = round(renewable, 3)
        else:
            renewable = None
            item["renewable_power_kw"] = None
        if load_val is not None and renewable is not None:
            item["net_load_kw"] = round(load_val - renewable, 3)
            item["renewable_penetration_pct"] = round(min(100.0, max(0.0, renewable / max(load_val, 1e-6) * 100.0)), 2) if load_val > 0 else 0.0
        else:
            item["net_load_kw"] = None
            item["renewable_penetration_pct"] = None

        # P10/P50/P90 概率区间与储能旋转备用建议裕度：应对「负荷上冲至 P90 + 新能源下挫至 P10」
        ren_p10, ren_p50, ren_p90 = _band_for(renewable, "renewable_power_kw", idx)
        load_p10, load_p50, load_p90 = _band_for(load_val, "load_kw", idx)
        item["renewable_p10_kw"] = ren_p10
        item["renewable_p50_kw"] = ren_p50
        item["renewable_p90_kw"] = ren_p90
        item["load_p10_kw"] = load_p10
        item["load_p50_kw"] = load_p50
        item["load_p90_kw"] = load_p90
        if load_p50 is not None or ren_p50 is not None:
            load_up = max(0.0, (load_p90 - load_p50)) if (load_p90 is not None and load_p50 is not None) else 0.0
            ren_down = max(0.0, (ren_p50 - ren_p10)) if (ren_p50 is not None and ren_p10 is not None) else 0.0
            item["storage_reserve_kw"] = round(load_up + ren_down, 3)
        else:
            item["storage_reserve_kw"] = None
        enriched.append(item)
    return enriched


def summarize_dispatch_series(rows: list[dict[str, object]]) -> dict[str, object]:
    """统计指定预测曲线的峰值、均值、累计量、储能建议备用裕度与极地调度风险提示。"""
    if not rows:
        return {
            "count": 0, "first": None, "peak_pv_kw": None, "peak_wind_kw": None,
            "peak_renewable_kw": None, "peak_load_kw": None, "min_load_kw": None,
            "peak_net_load_kw": None, "avg_penetration_pct": None,
            "peak_storage_reserve_kw": None, "avg_storage_reserve_kw": None,
            "max_wind_speed_mps": None, "min_temp_c": None, "max_solar_wm2": None,
            "renewable_kwh": None, "load_kwh": None, "alerts": [],
        }

    def vals(key: str) -> list[float]:
        return [float(r[key]) for r in rows if r.get(key) is not None]

    pvs, winds, rens = vals("pv_power_kw"), vals("wind_power_kw"), vals("renewable_power_kw")
    loads, nets, pens = vals("load_kw"), vals("net_load_kw"), vals("renewable_penetration_pct")
    reserves = vals("storage_reserve_kw")
    wspd, temps, solars = vals("wind_speed_mps"), vals("temperature_c"), vals("solar_radiation_wm2")

    alerts: list[dict[str, object]] = []
    max_wspd = max(wspd) if wspd else None
    min_temp = min(temps) if temps else None
    max_pen = max(pens) if pens else None
    min_net = min(nets) if nets else None
    if max_wspd is not None and max_wspd >= 15.0:
        alerts.append({"level": "warn", "code": "POLAR_HIGH_WIND", "value": round(max_wspd, 2), "unit": "m/s"})
    if min_temp is not None and min_temp <= -20.0:
        alerts.append({"level": "warn", "code": "POLAR_LOW_TEMP", "value": round(min_temp, 1), "unit": "°C"})
    if max_pen is not None and max_pen >= 85.0:
        alerts.append({"level": "info", "code": "HIGH_RENEWABLE_SHARE", "value": round(max_pen, 1), "unit": "%"})
    if min_net is not None and min_net < 0:
        alerts.append({"level": "warn", "code": "SURPLUS_CURTAIL_RISK", "value": round(abs(min_net), 1), "unit": "kW"})

    return {
        "count": len(rows),
        "first": rows[0],
        "start_time": rows[0].get("timestamp"),
        "end_time": rows[-1].get("timestamp"),
        "peak_pv_kw": round(max(pvs), 2) if pvs else None,
        "peak_wind_kw": round(max(winds), 2) if winds else None,
        "peak_renewable_kw": round(max(rens), 2) if rens else None,
        "peak_load_kw": round(max(loads), 2) if loads else None,
        "min_load_kw": round(min(loads), 2) if loads else None,
        "peak_net_load_kw": round(max(nets), 2) if nets else None,
        "avg_penetration_pct": round(sum(pens) / len(pens), 2) if pens else None,
        "peak_storage_reserve_kw": round(max(reserves), 2) if reserves else None,
        "avg_storage_reserve_kw": round(sum(reserves) / len(reserves), 2) if reserves else None,
        "max_wind_speed_mps": round(max_wspd, 2) if max_wspd is not None else None,
        "min_temp_c": round(min_temp, 2) if min_temp is not None else None,
        "max_solar_wm2": round(max(solars), 1) if solars else None,
        "renewable_kwh": round(sum(rens) * 0.25, 2) if rens else None,
        "load_kwh": round(sum(loads) * 0.25, 2) if loads else None,
        "alerts": alerts,
    }


def micro_weather_config_key(point_id: str) -> str:
    return f"microWeatherConfig.{point_id}"


def default_micro_weather_config(point_id: str) -> dict[str, object]:
    return {
        "point_id": point_id,
        "enable_local_calibration": True,
        "sampling_minutes": 15,
        "bias_window": 96,
        "fusion_method": "rolling_bias_correction",
        "qc_policy": "polar_physical_bounds",
        "week_ahead_strategy": "hybrid_ridge",
        "day_ahead_strategy": "nonlinear_boost",
        "intraday_strategy": "hybrid_ridge",
        "enable_wind_chill": True,
    }


def history_center_config_key(point_id: str) -> str:
    return f"historyDataConfig.{point_id}"


def default_history_center_config(point_id: str) -> dict[str, object]:
    return {
        "point_id": point_id,
        "lookback_steps": 672,
        "missing_fill": "time_interpolate",
        "curtailment_policy": "upper_envelope_filter",
        "envelope_quantile": 0.85,
        "drop_ratio": 0.45,
        "week_ahead_strategy": "hybrid_ridge",
        "day_ahead_strategy": "nonlinear_boost",
        "intraday_strategy": "hybrid_ridge",
    }


class AnalyticsService:
    """聚合查询与大屏数据服务，解耦 HTTP 路由与复杂分析计算。"""

    def __init__(self, runtime: Any) -> None:
        self.rt = runtime

    def latest_dispatch_rows(
        self,
        point_id: str,
        horizon: str,
        object_id: str | None = None,
        kind: str | None = None,
    ) -> tuple[str | None, list[dict[str, object]]]:
        """读取指定点位/对象与周期的最新成功预测结果并补算调度字段。"""
        rt = self.rt
        limit = rt.horizon_count(horizon)
        with rt.DB.connection() as conn:
            latest = conn.execute(
                """SELECT run_id, object_id FROM forecast_runs
                   WHERE point_id=? AND horizon=? AND status='success'
                     AND (? IS NULL OR object_id=?)
                     AND (? IS NULL OR forecast_kind=? OR forecast_kind='combined')
                   ORDER BY COALESCE(finished_at,started_at) DESC, started_at DESC LIMIT 1""",
                (point_id, horizon, object_id, object_id, kind, kind),
            ).fetchone()
        run_id = latest["run_id"] if latest else None
        rows = rt.DB.get_forecast_rows(point_id, horizon, limit, run_id, object_id if latest else None, kind)
        if not rows and object_id:
            rows = rt.DB.get_forecast_rows(point_id, horizon, limit, None, None, kind)
        return run_id, enrich_dispatch_rows(rows)

    def build_nwp_compare_payload(
        self,
        point_id: str = "P008",
        horizon: str = "day_ahead",
        metric: str = "wind_speed_mps",
    ) -> dict[str, object]:
        """构建多源公开 NWP（4+1 源）与加权融合、本地修正预测及实时天气的 7 线同图对比数据。"""
        rt = self.rt
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        if metric not in WEATHER_TARGETS:
            raise ValueError(f"unsupported weather metric: {metric}")

        pt = rt.point_record(point_id)
        effective_pid = point_id
        if pt and pt.get("domain") not in ("weather", "mixed") and pt.get("weather_point_id"):
            effective_pid = str(pt["weather_point_id"])

        settings = rt.DB.get_settings()
        base_weights: dict[str, float] = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else {
            "openmeteo-icon": 0.35, "visual-crossing": 0.20, "solcast-solar": 0.25, "meteoblue-nems": 0.20, "noaa-gfs": 0.15,
        }
        pt_wm = settings.get(f"nwpWeightsByPoint.{effective_pid}")
        glob_wm = settings.get("nwpWeightsByMetric")
        if isinstance(pt_wm, dict) and isinstance(pt_wm.get(metric), dict) and pt_wm[metric]:
            src_weights = {str(k): float(v) for k, v in pt_wm[metric].items()}
            weights_source = f"point:{effective_pid}:{metric}"
        elif isinstance(glob_wm, dict) and isinstance(glob_wm.get(metric), dict) and glob_wm[metric]:
            src_weights = {str(k): float(v) for k, v in glob_wm[metric].items()}
            weights_source = f"metric:{metric}"
        else:
            src_weights = {str(k): float(v) for k, v in base_weights.items()}
            weights_source = "global_default"
        api_keys: dict[str, object] = settings.get("nwpApiKeys") if isinstance(settings.get("nwpApiKeys"), dict) else {}
        sources_meta = rt.DB.list_nwp_sources()
        source_name_map = {str(s["source_id"]): str(s["name"]) for s in sources_meta}
        enabled_map = {str(s["source_id"]): bool(s.get("enabled", True)) for s in sources_meta}

        limit = min(max(rt.horizon_count(horizon), 96), 200)
        per_source_series: dict[str, pd.Series] = {}
        with rt.DB.connection() as conn:
            for s in sources_meta:
                sid = str(s["source_id"])
                rows_s = conn.execute(
                    """SELECT target_time_utc, issued_at_utc, wind_speed_mps, temperature_c, solar_radiation_wm2
                       FROM nwp_forecasts
                       WHERE point_id=? AND horizon=? AND source_id=?
                       ORDER BY target_time_utc DESC, issued_at_utc DESC LIMIT ?""",
                    (effective_pid, horizon, sid, limit * 2),
                ).fetchall()
                if not rows_s:
                    continue
                df_s = pd.DataFrame([dict(r) for r in rows_s])
                df_s["timestamp"] = pd.to_datetime(df_s["target_time_utc"], utc=True, format="ISO8601")
                df_s = df_s.sort_values(["timestamp", "issued_at_utc"]).drop_duplicates("timestamp", keep="last").set_index("timestamp")
                ser = pd.to_numeric(df_s[metric], errors="coerce").dropna().sort_index().tail(limit)
                if not ser.empty:
                    per_source_series[sid] = ser

        if not per_source_series:
            return {
                "point_id": point_id,
                "effective_weather_point_id": effective_pid,
                "point_name": str(pt["name"]) if pt else point_id,
                "horizon": horizon,
                "metric": metric,
                "unit": UNIT_MAP.get(metric, ""),
                "actual_source": "数据库暂无 NWP 预报数据",
                "local_obs_meta": {},
                "rankings": [],
                "series": [],
                "source_names": source_name_map,
                "has_data": False,
                "generated_at": rt.now_iso(),
            }

        latest_sid = max(per_source_series.keys(), key=lambda k: per_source_series[k].index.max())
        base_index = per_source_series[latest_sid].index[:limit]

        def align_to_base(ser: pd.Series) -> pd.Series:
            return ser.reindex(base_index)

        aligned_sources = {sid: align_to_base(s) for sid, s in per_source_series.items()}

        num_acc = pd.Series(0.0, index=base_index)
        den_acc = pd.Series(0.0, index=base_index)
        for sid, aligned in aligned_sources.items():
            if not enabled_map.get(sid, True):
                continue
            w = max(0.01, float(src_weights.get(sid, 0.2)))
            num_acc = num_acc + aligned.fillna(0.0) * w
            den_acc = den_acc + aligned.notna().astype(float) * w
        fused_series = num_acc / den_acc.where(den_acc > 0)

        _, local_fc_rows = self.latest_dispatch_rows(effective_pid, horizon, None, "weather")
        local_fc_series = pd.Series(dtype=float)
        if local_fc_rows:
            df_fc = pd.DataFrame(local_fc_rows)
            df_fc["timestamp"] = pd.to_datetime(df_fc["timestamp"], utc=True, format="ISO8601")
            if metric in df_fc.columns:
                s_fc = pd.Series(pd.to_numeric(df_fc[metric], errors="coerce").to_numpy(), index=df_fc["timestamp"]).dropna()
                s_fc = s_fc[~s_fc.index.duplicated(keep="last")].sort_index()
                local_fc_series = align_to_base(s_fc)

        obs_df, obs_meta = rt.resolve_weather_observation_frame(effective_pid)
        actual_series = pd.Series(dtype=float, index=base_index)
        actual_source = "weather.db · weather_observations"
        if not obs_df.empty and metric in obs_df.columns:
            s_obs = obs_df.set_index("timestamp")[metric].astype(float).dropna().sort_index()
            actual_series = align_to_base(s_obs)
        if actual_series.dropna().empty:
            actual_source = "weather.db 无同期实测"

        rankings: list[dict[str, object]] = []
        for s in sources_meta:
            sid = str(s["source_id"])
            ser = aligned_sources.get(sid)
            m = metric_values(actual_series, ser, target=metric) if ser is not None and not ser.empty else metric_values(pd.Series(dtype=float), pd.Series(dtype=float), target=metric)
            rankings.append({
                "id": sid,
                "name": str(s["name"]),
                "provider": str(s["provider"]),
                "kind": "nwp",
                "enabled": bool(s.get("enabled", True)),
                "weight": round(float(src_weights.get(sid, 0.2)), 3),
                "refresh_minutes": int(s.get("refresh_minutes") or 60),
                "requires_key": sid in {"visual-crossing", "solcast-solar", "meteoblue-nems"},
                "has_api_key": bool(str(api_keys.get(sid) or "").strip()),
                "sample_count": int(len(per_source_series.get(sid, []))),
                "metrics": m,
            })

        rankings.append({
            "id": "nwp_fused",
            "name": "多源 NWP 加权融合",
            "provider": "Ensemble NWP",
            "kind": "fused",
            "enabled": True,
            "weight": 1.0,
            "refresh_minutes": 15,
            "requires_key": False,
            "has_api_key": True,
            "sample_count": int(fused_series.notna().sum()),
            "metrics": metric_values(actual_series, fused_series, target=metric),
        })
        if not local_fc_series.empty:
            rankings.append({
                "id": "local_forecast",
                "name": "本平台本地修正预测",
                "provider": "NWP + 本地微气象",
                "kind": "local_model",
                "enabled": True,
                "weight": 1.0,
                "refresh_minutes": 15,
                "requires_key": False,
                "has_api_key": True,
                "sample_count": int(local_fc_series.notna().sum()),
                "metrics": metric_values(actual_series, local_fc_series, target=metric),
            })

        series_rows: list[dict[str, object]] = []
        for ts in base_index:
            row: dict[str, object] = {
                "timestamp": ts.isoformat(),
                "actual": round(float(actual_series.loc[ts]), 3) if pd.notna(actual_series.loc[ts]) else None,
                "nwp_fused": round(float(fused_series.loc[ts]), 3) if pd.notna(fused_series.loc[ts]) else None,
                "local_forecast": round(float(local_fc_series.loc[ts]), 3) if (not local_fc_series.empty and pd.notna(local_fc_series.loc[ts])) else None,
            }
            for sid, ser in aligned_sources.items():
                row[sid] = round(float(ser.loc[ts]), 3) if pd.notna(ser.loc[ts]) else None
            series_rows.append(row)

        return {
            "point_id": point_id,
            "effective_weather_point_id": effective_pid,
            "point_name": str(pt["name"]) if pt else point_id,
            "horizon": horizon,
            "metric": metric,
            "unit": UNIT_MAP.get(metric, ""),
            "actual_source": actual_source,
            "weights_source": weights_source,
            "metric_weights": src_weights,
            "local_obs_meta": obs_meta,
            "rankings": rankings,
            "series": series_rows,
            "source_names": source_name_map,
            "generated_at": rt.now_iso(),
        }

    def build_micro_weather_payload(
        self,
        point_id: str = "P008",
        horizon: str = "day_ahead",
        metric: str = "wind_speed_mps",
    ) -> dict[str, object]:
        """构建本地微气象配置中心全量视图：模型定义 + 本地观测展示 + 与多源 NWP 对比。"""
        rt = self.rt
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        if metric not in WEATHER_TARGETS:
            raise ValueError(f"unsupported weather metric: {metric}")

        all_points = rt.DB.list_points()
        weather_stations = [p for p in all_points if p.get("domain") == "weather"]
        pt = next((p for p in all_points if p["id"] == point_id), weather_stations[0] if weather_stations else None)
        pid = str(pt["id"]) if pt else point_id

        settings = rt.DB.get_settings()
        saved_cfg = settings.get(micro_weather_config_key(pid))
        config = {**default_micro_weather_config(pid), **(saved_cfg if isinstance(saved_cfg, dict) else {}), "point_id": pid}
        downstream_points = [
            {"id": p["id"], "name": p["name"], "domain": p.get("domain"), "scope_level": p.get("scope_level")}
            for p in all_points
            if str(p.get("weather_point_id") or "") == pid
        ]

        raw_obs = rt.DB.list_weather_observations(pid, 192)
        valid_cnt = sum(1 for r in raw_obs if str(r.get("quality_code") or "valid") == "valid")
        quality_pct = round(valid_cnt / len(raw_obs) * 100.0, 1) if raw_obs else 0.0
        obs_rows = [
            {
                "timestamp": str(r.get("timestamp_utc") or ""),
                "wind_speed_mps": round(float(r["wind_speed_mps"]), 3) if r.get("wind_speed_mps") is not None else None,
                "temperature_c": round(float(r["temperature_c"]), 2) if r.get("temperature_c") is not None else None,
                "solar_radiation_wm2": round(float(r["solar_radiation_wm2"]), 1) if r.get("solar_radiation_wm2") is not None else None,
                "source": str(r.get("source") or "local"),
                "quality_code": str(r.get("quality_code") or "valid"),
            }
            for r in reversed(raw_obs[:96])
        ]

        nwp_cmp = self.build_nwp_compare_payload(pid, horizon, metric)
        cmp_series = [
            {
                "timestamp": row["timestamp"],
                "actual": row.get("actual"),
                "local_model": row.get("local_forecast"),
                "nwp_fused": row.get("nwp_fused"),
                "err_local": round(float(row["local_forecast"]) - float(row["actual"]), 3)
                if row.get("local_forecast") is not None and row.get("actual") is not None else None,
                "err_nwp": round(float(row["nwp_fused"]) - float(row["actual"]), 3)
                if row.get("nwp_fused") is not None and row.get("actual") is not None else None,
            }
            for row in (nwp_cmp.get("series") or [])
        ]

        rank_map = {str(r["id"]): r.get("metrics") or {} for r in (nwp_cmp.get("rankings") or [])}
        m_local = rank_map.get("local_forecast") or {}
        m_nwp = rank_map.get("nwp_fused") or {}
        rmse_gain_pct = None
        if m_nwp.get("rmse") and m_local.get("rmse") is not None and float(m_nwp["rmse"]) > 1e-6:
            rmse_gain_pct = round((1.0 - float(m_local["rmse"]) / float(m_nwp["rmse"])) * 100.0, 1)

        return {
            "point_id": pid,
            "point_name": str(pt["name"]) if pt else pid,
            "lat": pt.get("lat") if pt else None,
            "lon": pt.get("lon") if pt else None,
            "horizon": horizon,
            "metric": metric,
            "unit": nwp_cmp.get("unit", ""),
            "stations": [{"id": s["id"], "name": s["name"], "lat": s.get("lat"), "lon": s.get("lon")} for s in weather_stations],
            "config": config,
            "downstream_points": downstream_points,
            "models": rt.DB.list_models(point_id=pid, target_kind="weather", limit=12),
            "summary": {
                "sample_count": len(raw_obs),
                "quality_pct": quality_pct,
                "latest": obs_rows[-1] if obs_rows else {},
                "rmse_gain_pct": rmse_gain_pct,
            },
            "observations": obs_rows,
            "compare_series": cmp_series,
            "compare_metrics": {"local_model": m_local, "nwp_fused": m_nwp, "rmse_gain_pct": rmse_gain_pct},
            "generated_at": rt.now_iso(),
        }

    def build_history_center_payload(
        self,
        point_id: str = "P001",
        horizon: str = "day_ahead",
        metric: str = "renewable_power_kw",
    ) -> dict[str, object]:
        """构建历史数据配置中心视图：未知限电去污定义 + 历史展示 + 去污前后结果对比。"""
        rt = self.rt
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        if metric not in {"renewable_power_kw", "pv_power_kw", "wind_power_kw", "load_kw"}:
            raise ValueError(f"unsupported history metric: {metric}")

        all_points = rt.DB.list_points()
        energy_points = [p for p in all_points if p.get("domain") != "weather"]
        pt = next((p for p in energy_points if p["id"] == point_id), energy_points[0] if energy_points else None)
        pid = str(pt["id"]) if pt else point_id

        settings = rt.DB.get_settings()
        saved_cfg = settings.get(history_center_config_key(pid))
        config = {**default_history_center_config(pid), **(saved_cfg if isinstance(saved_cfg, dict) else {}), "point_id": pid}

        raw_frame = rt.load_power_training_frame(pid)
        data_source = "SQLite/RTDB 本地历史实测"
        if raw_frame.empty:
            return {
                "point_id": pid,
                "point_name": str(pt["name"]) if pt else pid,
                "horizon": horizon,
                "metric": metric,
                "unit": "kW",
                "data_source": "数据库暂无该点位历史实测",
                "has_data": False,
                "points": [{"id": p["id"], "name": p["name"], "domain": p.get("domain"), "scope_level": p.get("scope_level")} for p in energy_points],
                "config": config,
                "summary": {"raw_samples": 0, "cleaned_samples": 0, "suspected_curtail_samples": 0, "confirmed_curtail_samples": 0, "rmse_gain_pct": None},
                "history_rows": [],
                "compare_series": [],
                "compare_metrics": {"cleaned_model": metric_values(pd.Series(dtype=float), pd.Series(dtype=float)), "raw_model": metric_values(pd.Series(dtype=float), pd.Series(dtype=float)), "rmse_gain_pct": None},
                "generated_at": rt.now_iso(),
            }
        raw_frame, prep_q = rt.prepare_power_training_frame(raw_frame)
        cleaned_frame, clean_info = rt.clean_unknown_curtailment_training_frame(
            raw_frame,
            policy=str(config.get("curtailment_policy") or "upper_envelope_filter"),
            quantile=float(config.get("envelope_quantile") or 0.85),
            drop_ratio=float(config.get("drop_ratio") or 0.45),
        )

        tail_df = raw_frame.tail(96).copy()
        history_rows: list[dict[str, object]] = []
        for _, r in tail_df.iterrows():
            pv = float(r["pv_power_kw"]) if pd.notna(r.get("pv_power_kw")) else 0.0
            wind = float(r["wind_power_kw"]) if pd.notna(r.get("wind_power_kw")) else 0.0
            load = float(r["load_kw"]) if pd.notna(r.get("load_kw")) else 0.0
            history_rows.append({
                "timestamp": pd.Timestamp(r["timestamp"]).isoformat(),
                "pv_power_kw": round(pv, 2),
                "wind_power_kw": round(wind, 2),
                "renewable_power_kw": round(pv + wind, 2),
                "load_kw": round(load, 2),
                "wind_speed_mps": round(float(r["wind_speed_mps"]), 2) if pd.notna(r.get("wind_speed_mps")) else None,
                "temperature_c": round(float(r["temperature_c"]), 1) if pd.notna(r.get("temperature_c")) else None,
                "source": str(r.get("source") or data_source),
            })

        compare_series: list[dict[str, object]] = []
        m_clean = metric_values(pd.Series(dtype=float), pd.Series(dtype=float))
        m_raw = metric_values(pd.Series(dtype=float), pd.Series(dtype=float))
        rmse_gain_pct = None
        if len(raw_frame) >= 64:
            holdout = min(48, max(16, len(raw_frame) // 6))
            val_df = raw_frame.iloc[-holdout:].copy().set_index("timestamp")
            raw_train = raw_frame.iloc[:-holdout].copy().set_index("timestamp")
            clean_train = cleaned_frame.loc[cleaned_frame["timestamp"] < val_df.index[0]].copy().set_index("timestamp")
            if len(clean_train) < 40:
                clean_train = raw_train

            limits = rt.capacity_limits(pid, None)
            targets = ("pv_power_kw", "wind_power_kw", "load_kw")
            val_weather = val_df[list(WEATHER_TARGETS)]
            strat = str(config.get("day_ahead_strategy") or "nonlinear_boost")
            if strat not in rt.MODEL_STRATEGIES or strat == "weighted_ensemble":
                strat = "hybrid_ridge"

            pred_clean = rt.predict_with_strategy(clean_train, targets, len(val_df), val_weather, limits, strat, f"hclean:{pid}:{strat}")
            pred_clean.index = val_df.index
            pred_raw = rt.predict_with_strategy(raw_train, targets, len(val_df), val_weather, limits, "ridge_baseline", f"hraw:{pid}")
            pred_raw.index = val_df.index

            def extract_col(df: pd.DataFrame) -> pd.Series:
                if metric == "renewable_power_kw":
                    return pd.to_numeric(df["pv_power_kw"], errors="coerce").fillna(0.0) + pd.to_numeric(df["wind_power_kw"], errors="coerce").fillna(0.0)
                return pd.to_numeric(df[metric], errors="coerce")

            s_act, s_clean, s_raw = extract_col(val_df), extract_col(pred_clean), extract_col(pred_raw)
            m_clean, m_raw = metric_values(s_act, s_clean), metric_values(s_act, s_raw)
            if m_raw.get("rmse") and m_clean.get("rmse") is not None and float(m_raw["rmse"]) > 1e-6:
                rmse_gain_pct = round((1.0 - float(m_clean["rmse"]) / float(m_raw["rmse"])) * 100.0, 1)

            compare_series = [
                {
                    "timestamp": ts.isoformat(),
                    "actual": round(float(s_act.loc[ts]), 3) if pd.notna(s_act.loc[ts]) else None,
                    "cleaned_pred": round(float(s_clean.loc[ts]), 3) if pd.notna(s_clean.loc[ts]) else None,
                    "raw_pred": round(float(s_raw.loc[ts]), 3) if pd.notna(s_raw.loc[ts]) else None,
                    "err_cleaned": round(float(s_clean.loc[ts] - s_act.loc[ts]), 3) if pd.notna(s_clean.loc[ts]) and pd.notna(s_act.loc[ts]) else None,
                    "err_raw": round(float(s_raw.loc[ts] - s_act.loc[ts]), 3) if pd.notna(s_raw.loc[ts]) and pd.notna(s_act.loc[ts]) else None,
                }
                for ts in val_df.index
            ]

        return {
            "point_id": pid,
            "point_name": str(pt["name"]) if pt else pid,
            "horizon": horizon,
            "metric": metric,
            "unit": "kW",
            "data_source": data_source,
            "points": [{"id": p["id"], "name": p["name"], "domain": p.get("domain"), "scope_level": p.get("scope_level")} for p in energy_points],
            "config": config,
            "summary": {
                "raw_samples": int(len(raw_frame)),
                "cleaned_samples": int(clean_info.get("kept_samples", len(cleaned_frame))),
                "suspected_curtail_samples": int(clean_info.get("suspected_total_samples", 0)),
                "confirmed_curtail_samples": int(prep_q.get("curtailment_samples", 0)),
                "rmse_gain_pct": rmse_gain_pct,
            },
            "history_rows": history_rows,
            "compare_series": compare_series,
            "compare_metrics": {"cleaned_model": m_clean, "raw_model": m_raw, "rmse_gain_pct": rmse_gain_pct},
            "generated_at": rt.now_iso(),
        }

    def build_daily_dashboard_payload(
        self,
        point_id: str = "P001",
        day: str = "today",
        target_date: str | None = None,
    ) -> dict[str, object]:
        """构建主页面「当日 / 次日 / 指定日」全景大屏数据：100% 直读三库物理表，零合成零造假。"""
        rt = self.rt
        if day not in {"today", "tomorrow"}:
            raise ValueError("day must be today or tomorrow")

        pt = rt.point_record(point_id)
        pid = str(pt["id"]) if pt else point_id
        weather_pid = str(pt.get("weather_point_id") or ("P008" if (not pt or pt.get("domain") != "weather") else pid))
        if pt and pt.get("domain") == "weather":
            weather_pid = pid

        now_ts = pd.Timestamp(rt.now_dt()).floor("15min")
        if target_date and len(str(target_date).strip()) >= 10:
            day_start = pd.Timestamp(f"{str(target_date).strip()[:10]}T00:00:00Z")
        else:
            day_start = now_ts.normalize() + (pd.Timedelta(days=1) if day == "tomorrow" else pd.Timedelta(0))
        day_end = day_start + pd.Timedelta(days=1) - pd.Timedelta(minutes=15)
        grid = pd.date_range(start=day_start, periods=96, freq="15min", tz="UTC")
        start_iso, end_iso = day_start.isoformat(), day_end.isoformat()

        def rows_to_series(rows_list: list[dict[str, object]]) -> pd.Series:
            if not rows_list:
                return pd.Series(np.nan, index=grid, dtype=float)
            idx = pd.to_datetime([r["timestamp_utc"] for r in rows_list], utc=True, format="ISO8601")
            s = pd.Series([float(r["value"]) for r in rows_list], index=idx, dtype=float)
            s = s[~s.index.duplicated(keep="last")].sort_index()
            return s.reindex(grid)

        if hasattr(rt.DB, "query_daily_bundle"):
            bundle = rt.DB.query_daily_bundle(pid, weather_pid, start_iso, end_iso)
            pred_b = bundle.get("predicted", {})
            act_b = bundle.get("actual", {})
            p_wspd = rows_to_series(pred_b.get("wind_speed_mps", []))
            p_temp = rows_to_series(pred_b.get("temperature_c", []))
            p_solar = rows_to_series(pred_b.get("solar_radiation_wm2", []))
            p_pv = rows_to_series(pred_b.get("pv_power_kw", []))
            p_wind = rows_to_series(pred_b.get("wind_power_kw", []))
            p_ren = rows_to_series(pred_b.get("renewable_power_kw", []))
            p_load = rows_to_series(pred_b.get("load_kw", []))
            a_wspd = rows_to_series(act_b.get("wind_speed_mps", []))
            a_temp = rows_to_series(act_b.get("temperature_c", []))
            a_solar = rows_to_series(act_b.get("solar_radiation_wm2", []))
            a_pv = rows_to_series(act_b.get("pv_power_kw", []))
            a_wind = rows_to_series(act_b.get("wind_power_kw", []))
            a_ren = rows_to_series(act_b.get("renewable_power_kw", []))
            a_load = rows_to_series(act_b.get("load_kw", []))
        else:
            def load_pred_series(target_pid: str, col: str) -> pd.Series:
                merged = pd.Series(np.nan, index=grid, dtype=float)
                for h in ("day_ahead", "week_ahead", "ultrashort", "hour_ahead"):
                    s = rows_to_series(rt.DB.query_forecasts_in_range(target_pid, col, h, start_iso, end_iso))
                    merged = merged.combine_first(s)
                return merged

            def load_actual_series(target_pid: str, col: str) -> pd.Series:
                return rows_to_series(rt.DB.query_measurements_in_range(target_pid, col, start_iso, end_iso))

            p_wspd = load_pred_series(weather_pid, "wind_speed_mps")
            p_temp = load_pred_series(weather_pid, "temperature_c")
            p_solar = load_pred_series(weather_pid, "solar_radiation_wm2")
            p_pv = load_pred_series(pid, "pv_power_kw")
            p_wind = load_pred_series(pid, "wind_power_kw")
            p_ren = load_pred_series(pid, "renewable_power_kw")
            p_load = load_pred_series(pid, "load_kw")
            a_wspd = load_actual_series(weather_pid, "wind_speed_mps")
            a_temp = load_actual_series(weather_pid, "temperature_c")
            a_solar = load_actual_series(weather_pid, "solar_radiation_wm2")
            a_pv = load_actual_series(pid, "pv_power_kw")
            a_wind = load_actual_series(pid, "wind_power_kw")
            a_ren = load_actual_series(pid, "renewable_power_kw")
            a_load = load_actual_series(pid, "load_kw")
        if p_ren.isna().all() and (p_pv.notna().any() or p_wind.notna().any()):
            p_ren = p_pv.fillna(0.0) + p_wind.fillna(0.0)
            p_ren = p_ren.where(p_pv.notna() | p_wind.notna())
        if a_ren.isna().all() and (a_pv.notna().any() or a_wind.notna().any()):
            a_ren = a_pv.fillna(0.0) + a_wind.fillna(0.0)
            a_ren = a_ren.where(a_pv.notna() | a_wind.notna())

        def val_or_none(s: pd.Series, ts: pd.Timestamp, digits: int = 2) -> float | None:
            v = s.loc[ts]
            return None if pd.isna(v) else round(float(v), digits)

        def last_valid_idx(series_list: list[pd.Series]) -> int:
            for i in range(len(grid) - 1, -1, -1):
                if any(pd.notna(s.iloc[i]) for s in series_list):
                    return i
            return 0

        cur_idx = last_valid_idx([a_ren, a_load, a_wspd, p_ren, p_load, p_wspd])
        has_data = any(
            s.notna().any()
            for s in (p_wspd, p_temp, p_solar, p_pv, p_wind, p_ren, p_load, a_wspd, a_temp, a_solar, a_pv, a_wind, a_ren, a_load)
        )

        # 读取该点位生效模型的历史残差分位表，与当日实测残差互补，构建三域 P10–P90 概率置信带与储能备用裕度
        model_qmap: dict[str, dict[str, object]] = {}
        try:
            if hasattr(rt, "_load_point_quantile_map"):
                model_qmap.update(rt._load_point_quantile_map(pid, "day_ahead") or {})
                if weather_pid != pid:
                    for k, v in (rt._load_point_quantile_map(weather_pid, "day_ahead") or {}).items():
                        model_qmap.setdefault(k, v)
        except Exception:
            pass

        limits = rt.capacity_limits(pid, None) if hasattr(rt, "capacity_limits") else {}

        def _compute_band(pred_s: pd.Series, act_s: pd.Series, key: str) -> tuple[pd.Series, pd.Series, dict[str, object]]:
            if pred_s.isna().all():
                nan_s = pd.Series(np.nan, index=grid, dtype=float)
                return nan_s, nan_s, {"picp_80": None, "interval_width": None, "sample_count": 0}
            q_live = calibrate_residual_quantiles(act_s, pred_s)
            q_used = q_live if int(q_live.get("samples", 0)) >= 12 else (model_qmap.get(key) or q_live)
            p10_s, _, p90_s = apply_quantile_bands(
                pred_s,
                q_used,
                target=key,
                upper_limit=limits.get(key),
                solar_radiation=p_solar if key == "pv_power_kw" else None,
                grow_with_lead=False,
            )
            cov = quantile_coverage_metrics(act_s, p10_s, p90_s)
            return p10_s, p90_s, cov

        wspd_p10, wspd_p90, cov_wspd = _compute_band(p_wspd, a_wspd, "wind_speed_mps")
        temp_p10, temp_p90, cov_temp = _compute_band(p_temp, a_temp, "temperature_c")
        solar_p10, solar_p90, cov_solar = _compute_band(p_solar, a_solar, "solar_radiation_wm2")
        pv_p10, pv_p90, cov_pv = _compute_band(p_pv, a_pv, "pv_power_kw")
        wind_p10, wind_p90, cov_wind = _compute_band(p_wind, a_wind, "wind_power_kw")
        ren_p10, ren_p90, cov_ren = _compute_band(p_ren, a_ren, "renewable_power_kw")
        load_p10, load_p90, cov_load = _compute_band(p_load, a_load, "load_kw")

        series_rows: list[dict[str, object]] = []
        reserve_vals: list[float] = []
        ren_down_vals: list[float] = []
        load_up_vals: list[float] = []
        for ts in grid:
            pv_p, wd_p, rn_p, ld_p = val_or_none(p_pv, ts), val_or_none(p_wind, ts), val_or_none(p_ren, ts), val_or_none(p_load, ts)
            rn_lo, rn_hi = val_or_none(ren_p10, ts), val_or_none(ren_p90, ts)
            ld_lo, ld_hi = val_or_none(load_p10, ts), val_or_none(load_p90, ts)
            net_l = round(ld_p - rn_p, 2) if (ld_p is not None and rn_p is not None) else None
            pen = round(min(100.0, max(0.0, rn_p / max(ld_p, 1e-6) * 100.0)), 1) if (ld_p is not None and ld_p > 0 and rn_p is not None) else None
            ren_down = max(0.0, rn_p - rn_lo) if (rn_p is not None and rn_lo is not None) else None
            load_up = max(0.0, ld_hi - ld_p) if (ld_p is not None and ld_hi is not None) else None
            if ren_down is not None or load_up is not None:
                res_kw = round((ren_down or 0.0) + (load_up or 0.0), 2)
                reserve_vals.append(res_kw)
                if ren_down is not None:
                    ren_down_vals.append(ren_down)
                if load_up is not None:
                    load_up_vals.append(load_up)
            else:
                res_kw = None
            series_rows.append({
                "timestamp": ts.isoformat(),
                "wind_speed_mps": val_or_none(p_wspd, ts),
                "wind_speed_mps_p10": val_or_none(wspd_p10, ts),
                "wind_speed_mps_p90": val_or_none(wspd_p90, ts),
                "wind_speed_actual": val_or_none(a_wspd, ts),
                "temperature_c": val_or_none(p_temp, ts),
                "temperature_c_p10": val_or_none(temp_p10, ts),
                "temperature_c_p90": val_or_none(temp_p90, ts),
                "temperature_actual": val_or_none(a_temp, ts),
                "solar_radiation_wm2": val_or_none(p_solar, ts, 1),
                "solar_radiation_wm2_p10": val_or_none(solar_p10, ts, 1),
                "solar_radiation_wm2_p90": val_or_none(solar_p90, ts, 1),
                "solar_radiation_actual": val_or_none(a_solar, ts, 1),
                "pv_power_kw": pv_p,
                "pv_power_kw_p10": val_or_none(pv_p10, ts),
                "pv_power_kw_p90": val_or_none(pv_p90, ts),
                "pv_actual": val_or_none(a_pv, ts),
                "wind_power_kw": wd_p,
                "wind_power_kw_p10": val_or_none(wind_p10, ts),
                "wind_power_kw_p90": val_or_none(wind_p90, ts),
                "wind_actual": val_or_none(a_wind, ts),
                "renewable_power_kw": rn_p,
                "renewable_power_kw_p10": rn_lo,
                "renewable_power_kw_p90": rn_hi,
                "renewable_actual": val_or_none(a_ren, ts),
                "load_kw": ld_p,
                "load_kw_p10": ld_lo,
                "load_kw_p90": ld_hi,
                "load_actual": val_or_none(a_load, ts),
                "net_load_kw": net_l,
                "renewable_penetration_pct": pen,
                "storage_reserve_kw": res_kw,
            })

        def stat_entry(key: str, label: str, group: str, unit: str, pred: pd.Series, act: pd.Series, is_power: bool) -> dict[str, object]:
            valid_p = pred.dropna()
            valid_a = act.dropna()
            rt_val = round(float(valid_a.iloc[-1]), 2) if len(valid_a) else None
            pred_now = round(float(pred.iloc[cur_idx]), 2) if pd.notna(pred.iloc[cur_idx]) else (round(float(valid_p.iloc[-1]), 2) if len(valid_p) else None)
            return {
                "key": key, "label": label, "group": group, "unit": unit,
                "realtime": rt_val,
                "pred_now": pred_now,
                "max": round(float(valid_p.max()), 2) if len(valid_p) else None,
                "min": round(float(valid_p.min()), 2) if len(valid_p) else None,
                "avg": round(float(valid_p.mean()), 2) if len(valid_p) else None,
                "energy_kwh": round(float(valid_p.sum() * 0.25), 1) if is_power and len(valid_p) else None,
                "metrics": metric_values(act, pred, target=key),
            }

        stats_list = [
            stat_entry("wind_speed_mps", "风速", "weather", "m/s", p_wspd, a_wspd, False),
            stat_entry("temperature_c", "气温", "weather", "°C", p_temp, a_temp, False),
            stat_entry("solar_radiation_wm2", "太阳辐射", "weather", "W/m²", p_solar, a_solar, False),
            stat_entry("pv_power_kw", "光伏出力", "renewable", "kW", p_pv, a_pv, True),
            stat_entry("wind_power_kw", "风电出力", "renewable", "kW", p_wind, a_wind, True),
            stat_entry("renewable_power_kw", "新能源总出力", "renewable", "kW", p_ren, a_ren, True),
            stat_entry("load_kw", "系统总负荷", "load", "kW", p_load, a_load, True),
        ]

        def group_pr(grp: str) -> float | None:
            vals = [float(x["metrics"]["pass_rate"]) for x in stats_list if x["group"] == grp and x["metrics"].get("pass_rate") is not None]
            return round(float(np.mean(vals)), 1) if vals else None

        pass_w, pass_r, pass_l = group_pr("weather"), group_pr("renewable"), group_pr("load")
        valid_groups = [v for v in (pass_w, pass_r, pass_l) if v is not None]
        nwp_sources = rt.DB.list_nwp_sources()
        obs_stations = rt.observation_summary(None)
        bounds = rt.DB.get_data_date_bounds(pid, str(pt.get("domain") or "renewable") if pt else "renewable")

        def snap_last(s: pd.Series, digits: int = 2) -> float | None:
            v = s.dropna()
            return round(float(v.iloc[-1]), digits) if len(v) else None

        snap_ren = snap_last(a_ren)
        snap_load = snap_last(a_load)

        return {
            "point_id": pid,
            "point_name": str(pt["name"]) if pt else pid,
            "weather_point_id": weather_pid,
            "day": day,
            "date_str": day_start.strftime("%Y-%m-%d"),
            "has_data": has_data,
            "available_date_range": bounds,
            "realtime_index": cur_idx,
            "realtime_timestamp": grid[cur_idx].isoformat(),
            "realtime_snapshot": {
                "wind_speed_mps": snap_last(a_wspd),
                "temperature_c": snap_last(a_temp),
                "solar_radiation_wm2": snap_last(a_solar, 1),
                "pv_power_kw": snap_last(a_pv),
                "wind_power_kw": snap_last(a_wind),
                "renewable_power_kw": snap_ren,
                "load_kw": snap_load,
                "net_load_kw": round(snap_load - snap_ren, 2) if (snap_load is not None and snap_ren is not None) else None,
                "penetration_pct": round(min(100.0, max(0.0, snap_ren / max(snap_load, 1e-6) * 100.0)), 1) if (snap_load is not None and snap_load > 0 and snap_ren is not None) else None,
            },
            "pass_rates": {
                "weather": pass_w, "renewable": pass_r, "load": pass_l,
                "overall": round(float(np.mean(valid_groups)), 1) if valid_groups else None,
            },
            "polar_season_phase": polar_season_phase(grid),
            "interval_coverage": {
                "wind_speed_mps": cov_wspd,
                "temperature_c": cov_temp,
                "solar_radiation_wm2": cov_solar,
                "pv_power_kw": cov_pv,
                "wind_power_kw": cov_wind,
                "renewable_power_kw": cov_ren,
                "load_kw": cov_load,
            },
            "reserve_summary": {
                "peak_storage_reserve_kw": round(max(reserve_vals), 2) if reserve_vals else None,
                "avg_storage_reserve_kw": round(float(np.mean(reserve_vals)), 2) if reserve_vals else None,
                "peak_renewable_down_kw": round(max(ren_down_vals), 2) if ren_down_vals else None,
                "peak_load_up_kw": round(max(load_up_vals), 2) if load_up_vals else None,
            },
            "stats": stats_list,
            "series": series_rows,
            "data_sources": {
                "nwp_enabled": sum(1 for n in nwp_sources if n.get("enabled")),
                "nwp_total": len(nwp_sources),
                "micro_station_count": len(obs_stations),
            },
            "recent_runs": rt.DB.list_runs(limit=10),
            "generated_at": rt.now_iso(),
        }

    def build_realtime_monitor_payload(
        self,
        point_id: str,
        metric: str | None = None,
        window_mode: str = "today",
        target_value: str | None = None,
    ) -> dict[str, object]:
        """构建实时监视四线同图（周前/日前/日内超短期/实时值）：100% 直读三库物理表，零合成零造假。"""
        rt = self.rt
        valid_modes = {"now", "today", "this_month", "this_year", "at_time", "date", "month", "year"}
        if window_mode not in valid_modes:
            raise ValueError(f"unsupported window_mode: {window_mode}")

        pt = rt.point_record(point_id)
        domain = str(pt.get("domain") or "mixed") if pt else "mixed"
        if not metric:
            metric = "wind_speed_mps" if domain == "weather" else "load_kw" if domain == "load" else "renewable_power_kw"

        now_ts = pd.Timestamp(rt.now_dt()).floor("15min")
        if window_mode == "now":
            start_ts, end_ts, agg_freq = now_ts - pd.Timedelta(hours=4), now_ts + pd.Timedelta(hours=4), "15min"
        elif window_mode == "today":
            day_start = now_ts.normalize()
            start_ts, end_ts, agg_freq = day_start, day_start + pd.Timedelta(days=1) - pd.Timedelta(minutes=15), "15min"
        elif window_mode == "this_month":
            m_start = now_ts.replace(day=1).normalize()
            next_m = (m_start + pd.Timedelta(days=32)).replace(day=1)
            start_ts, end_ts, agg_freq = m_start, next_m - pd.Timedelta(minutes=15), "1D"
        elif window_mode == "this_year":
            y_start = now_ts.replace(month=1, day=1).normalize()
            start_ts, end_ts, agg_freq = y_start, y_start.replace(year=y_start.year + 1) - pd.Timedelta(minutes=15), "1ME"
        elif window_mode == "at_time":
            anchor = pd.Timestamp(rt.parse_dt(target_value)).floor("15min") if target_value else now_ts
            start_ts, end_ts, agg_freq = anchor - pd.Timedelta(hours=3), anchor + pd.Timedelta(hours=3), "15min"
        elif window_mode == "date":
            d_str = str(target_value or now_ts.strftime("%Y-%m-%d"))[:10]
            day_start = pd.Timestamp(f"{d_str}T00:00:00Z")
            start_ts, end_ts, agg_freq = day_start, day_start + pd.Timedelta(days=1) - pd.Timedelta(minutes=15), "15min"
        elif window_mode == "month":
            m_str = str(target_value or now_ts.strftime("%Y-%m"))[:7]
            m_start = pd.Timestamp(f"{m_str}-01T00:00:00Z")
            next_m = (m_start + pd.Timedelta(days=32)).replace(day=1)
            start_ts, end_ts, agg_freq = m_start, next_m - pd.Timedelta(minutes=15), "1D"
        else:
            y_num = int(str(target_value or now_ts.year)[:4])
            y_start = pd.Timestamp(f"{y_num}-01-01T00:00:00Z")
            start_ts, end_ts, agg_freq = y_start, pd.Timestamp(f"{y_num + 1}-01-01T00:00:00Z") - pd.Timedelta(minutes=15), "1ME"

        grid = pd.date_range(start=start_ts, end=end_ts, freq="15min" if agg_freq == "15min" else "1D" if agg_freq == "1D" else "MS", tz="UTC")
        start_iso, end_iso = start_ts.isoformat(), end_ts.isoformat()

        def aggregate_rows(rows_list: list[dict[str, object]]) -> pd.Series:
            if not rows_list:
                return pd.Series(np.nan, index=grid, dtype=float)
            idx = pd.to_datetime([r["timestamp_utc"] for r in rows_list], utc=True, format="ISO8601")
            s = pd.Series([float(r["value"]) for r in rows_list], index=idx, dtype=float)
            s = s[~s.index.duplicated(keep="last")].sort_index()
            if agg_freq == "15min":
                return s.reindex(grid)
            return s.resample("1D" if agg_freq == "1D" else "MS").mean().reindex(grid)

        actual_rows = rt.DB.query_measurements_in_range(point_id, metric, start_iso, end_iso)
        week_rows = rt.DB.query_forecasts_in_range(point_id, metric, "week_ahead", start_iso, end_iso)
        day_rows = rt.DB.query_forecasts_in_range(point_id, metric, "day_ahead", start_iso, end_iso)
        intra_rows = rt.DB.query_forecasts_in_range(point_id, metric, "ultrashort", start_iso, end_iso)
        if not intra_rows:
            intra_rows = rt.DB.query_forecasts_in_range(point_id, metric, "hour_ahead", start_iso, end_iso)

        actual_s = aggregate_rows(actual_rows)
        week_s = aggregate_rows(week_rows)
        day_s = aggregate_rows(day_rows)
        intra_s = aggregate_rows(intra_rows)

        has_data = bool(actual_s.notna().any() or week_s.notna().any() or day_s.notna().any() or intra_s.notna().any())
        actual_source = "SQLite3 三库实测表" if actual_s.notna().any() else "数据库暂无该时段实测"
        bounds = rt.DB.get_data_date_bounds(point_id, metric)

        # 为实时四线监视叠加概率分位区间（P10–P90）：优先以日内/日前曲线为中心，依据同窗实测残差做共形校准
        band_source_name = None
        band_center = pd.Series(dtype=float, index=grid)
        for cand_name, cand_s in (("intraday", intra_s), ("day_ahead", day_s), ("week_ahead", week_s)):
            if cand_s.notna().any():
                band_source_name = cand_name
                band_center = cand_s
                break
        if band_source_name is not None:
            q_info = calibrate_residual_quantiles(actual_s, band_center)
            p10_s, _, p90_s = apply_quantile_bands(
                band_center,
                q_info,
                target=metric,
                grow_with_lead=False,
            )
            cov_metrics = quantile_coverage_metrics(actual_s, p10_s, p90_s)
        else:
            p10_s = pd.Series(np.nan, index=grid, dtype=float)
            p90_s = pd.Series(np.nan, index=grid, dtype=float)
            cov_metrics = {"picp_80": None, "interval_width": None, "sample_count": 0}

        series_rows = []
        for idx in grid:
            a = None if pd.isna(actual_s.loc[idx]) else round(float(actual_s.loc[idx]), 3)
            w = None if pd.isna(week_s.loc[idx]) else round(float(week_s.loc[idx]), 3)
            d = None if pd.isna(day_s.loc[idx]) else round(float(day_s.loc[idx]), 3)
            u = None if pd.isna(intra_s.loc[idx]) else round(float(intra_s.loc[idx]), 3)
            lo = None if pd.isna(p10_s.loc[idx]) else round(float(p10_s.loc[idx]), 3)
            hi = None if pd.isna(p90_s.loc[idx]) else round(float(p90_s.loc[idx]), 3)
            series_rows.append({
                "timestamp": idx.isoformat(), "actual": a, "week_ahead": w, "day_ahead": d, "intraday": u,
                "p10": lo, "p90": hi,
                "err_week": round(w - a, 3) if (a is not None and w is not None) else None,
                "err_day": round(d - a, 3) if (a is not None and d is not None) else None,
                "err_intraday": round(u - a, 3) if (a is not None and u is not None) else None,
            })

        latest_row = None
        for r in reversed(series_rows):
            if any(r[k] is not None for k in ("actual", "intraday", "day_ahead", "week_ahead")):
                latest_row = r
                break

        return {
            "point_id": point_id,
            "point_name": pt["name"] if pt else point_id,
            "scope_level": pt.get("scope_level", "grid") if pt else "grid",
            "domain": domain,
            "metric": metric,
            "unit": UNIT_MAP.get(metric, ""),
            "window_mode": window_mode,
            "target_value": target_value,
            "granularity": agg_freq,
            "start_utc": start_ts.isoformat(),
            "end_utc": end_ts.isoformat(),
            "has_data": has_data,
            "available_date_range": bounds,
            "actual_source": actual_source,
            "run_ids": {
                "week_ahead": week_rows[-1]["run_id"] if week_rows else None,
                "day_ahead": day_rows[-1]["run_id"] if day_rows else None,
                "intraday": intra_rows[-1]["run_id"] if intra_rows else None,
            },
            "metrics": {
                "week_ahead": metric_values(actual_s, week_s, target=metric),
                "day_ahead": metric_values(actual_s, day_s, target=metric),
                "intraday": metric_values(actual_s, intra_s, target=metric),
            },
            "interval_coverage": {
                "source_horizon": band_source_name,
                **cov_metrics,
            },
            "latest": latest_row,
            "series": series_rows,
            "generated_at": rt.now_iso(),
        }

    def build_period_stats_payload(
        self,
        point_id: str = "P001",
        granularity: str = "day",
        target: str | None = None,
        metric: str = "renewable_power_kw",
        horizon: str = "day_ahead",
    ) -> dict[str, object]:
        """按日统计各时刻、按月统计各日、按年统计各月：100% 基于三库真实记录分组聚合，零公式伪造。"""
        rt = self.rt
        if granularity not in {"day", "month", "year"}:
            raise ValueError("granularity must be day, month, or year")
        if horizon not in {"week_ahead", "day_ahead", "ultrashort"}:
            raise ValueError("horizon must be week_ahead, day_ahead, or ultrashort")

        pt = rt.point_record(point_id)
        pid = str(pt["id"]) if pt else point_id
        now_ts = pd.Timestamp(rt.now_dt()).floor("15min")
        is_power = metric in {"renewable_power_kw", "pv_power_kw", "wind_power_kw", "load_kw"}
        unit = UNIT_MAP.get(metric, "")

        if granularity == "day":
            target_str = str(target or now_ts.strftime("%Y-%m-%d"))[:10]
            start_ts = pd.Timestamp(f"{target_str}T00:00:00Z")
            end_ts = start_ts + pd.Timedelta(days=1) - pd.Timedelta(minutes=15)
            bucket_index = pd.date_range(start=start_ts, periods=24, freq="1h", tz="UTC")
            bucket_keys = [ts.strftime("%H:00") for ts in bucket_index]
            key_fn = lambda s: s.dt.strftime("%H:00")
        elif granularity == "month":
            target_str = str(target or now_ts.strftime("%Y-%m"))[:7]
            start_ts = pd.Timestamp(f"{target_str}-01T00:00:00Z")
            next_m = (start_ts + pd.Timedelta(days=32)).replace(day=1)
            end_ts = next_m - pd.Timedelta(minutes=15)
            bucket_index = pd.date_range(start=start_ts, end=end_ts, freq="1D", tz="UTC")
            bucket_keys = [ts.strftime("%m-%d") for ts in bucket_index]
            key_fn = lambda s: s.dt.strftime("%m-%d")
        else:
            y_num = int(str(target or now_ts.year)[:4])
            target_str = str(y_num)
            start_ts = pd.Timestamp(f"{y_num}-01-01T00:00:00Z")
            end_ts = pd.Timestamp(f"{y_num + 1}-01-01T00:00:00Z") - pd.Timedelta(minutes=15)
            bucket_index = pd.date_range(start=start_ts, end=end_ts, freq="MS", tz="UTC")
            bucket_keys = [ts.strftime("%Y-%m") for ts in bucket_index]
            key_fn = lambda s: s.dt.strftime("%Y-%m")

        start_iso, end_iso = start_ts.isoformat(), end_ts.isoformat()
        act_rows = rt.DB.query_measurements_in_range(pid, metric, start_iso, end_iso)
        prd_rows = rt.DB.query_forecasts_in_range(pid, metric, horizon, start_iso, end_iso)

        act_s = (
            pd.Series(
                [float(r["value"]) for r in act_rows],
                index=pd.to_datetime([r["timestamp_utc"] for r in act_rows], utc=True, format="ISO8601"),
                dtype=float,
            )
            if act_rows else pd.Series(dtype=float)
        )
        if not act_s.empty:
            act_s = act_s[~act_s.index.duplicated(keep="last")].sort_index()

        prd_s = (
            pd.Series(
                [float(r["value"]) for r in prd_rows],
                index=pd.to_datetime([r["timestamp_utc"] for r in prd_rows], utc=True, format="ISO8601"),
                dtype=float,
            )
            if prd_rows else pd.Series(dtype=float)
        )
        if not prd_s.empty:
            prd_s = prd_s[~prd_s.index.duplicated(keep="last")].sort_index()

        union_idx = act_s.index.union(prd_s.index).sort_values()
        frame = pd.DataFrame({"actual": act_s.reindex(union_idx), "pred": prd_s.reindex(union_idx)}, index=union_idx)
        if not frame.empty:
            frame["bkey"] = key_fn(pd.Series(frame.index, index=frame.index))

        buckets: list[dict[str, object]] = []
        act_kwh_list: list[float] = []
        prd_kwh_list: list[float] = []
        err_kwh_list: list[float] = []

        for b_ts, b_lbl in zip(bucket_index, bucket_keys):
            sub = frame.loc[frame["bkey"] == b_lbl] if not frame.empty else pd.DataFrame(columns=["actual", "pred"])
            a_col = sub["actual"].dropna() if not sub.empty else pd.Series(dtype=float)
            p_col = sub["pred"].dropna() if not sub.empty else pd.Series(dtype=float)
            m = metric_values(sub["actual"], sub["pred"], target=metric) if not sub.empty else metric_values(pd.Series(dtype=float), pd.Series(dtype=float), target=metric)
            a_avg = round(float(a_col.mean()), 2) if len(a_col) else None
            p_avg = round(float(p_col.mean()), 2) if len(p_col) else None
            a_kwh = round(float(a_col.sum() * 0.25), 2) if is_power and len(a_col) else None
            p_kwh = round(float(p_col.sum() * 0.25), 2) if is_power and len(p_col) else None
            e_kwh = round(p_kwh - a_kwh, 2) if (a_kwh is not None and p_kwh is not None) else None
            if a_kwh is not None:
                act_kwh_list.append(a_kwh)
            if p_kwh is not None:
                prd_kwh_list.append(p_kwh)
            if e_kwh is not None:
                err_kwh_list.append(e_kwh)
            buckets.append({
                "bucket": b_lbl,
                "timestamp": b_ts.isoformat(),
                "actual_avg": a_avg,
                "pred_avg": p_avg,
                "actual_max": round(float(a_col.max()), 2) if len(a_col) else None,
                "pred_max": round(float(p_col.max()), 2) if len(p_col) else None,
                "actual_min": round(float(a_col.min()), 2) if len(a_col) else None,
                "pred_min": round(float(p_col.min()), 2) if len(p_col) else None,
                "actual_kwh": a_kwh,
                "pred_kwh": p_kwh,
                "error_kwh": e_kwh,
                "error": round(p_avg - a_avg, 3) if (a_avg is not None and p_avg is not None) else None,
                "mae": m["mae"], "rmse": m["rmse"], "bias": m["bias"],
                "nmae": m["nmae"], "r2": m["r2"], "pass_rate": m["pass_rate"],
                "samples": int(len(sub)),
            })

        overall_a = frame["actual"].dropna() if not frame.empty else pd.Series(dtype=float)
        overall_p = frame["pred"].dropna() if not frame.empty else pd.Series(dtype=float)
        has_data = bool(len(overall_a) > 0 or len(overall_p) > 0)
        bounds = rt.DB.get_data_date_bounds(pid, metric)

        summary = {
            "actual_max": round(float(overall_a.max()), 2) if len(overall_a) else None,
            "actual_min": round(float(overall_a.min()), 2) if len(overall_a) else None,
            "actual_avg": round(float(overall_a.mean()), 2) if len(overall_a) else None,
            "pred_max": round(float(overall_p.max()), 2) if len(overall_p) else None,
            "pred_min": round(float(overall_p.min()), 2) if len(overall_p) else None,
            "pred_avg": round(float(overall_p.mean()), 2) if len(overall_p) else None,
            "actual_kwh": round(float(sum(act_kwh_list)), 1) if is_power and act_kwh_list else None,
            "pred_kwh": round(float(sum(prd_kwh_list)), 1) if is_power and prd_kwh_list else None,
            "kwh_bias": round(float(np.mean(err_kwh_list)), 1) if is_power and err_kwh_list else None,
            "kwh_mae": round(float(np.mean([abs(x) for x in err_kwh_list])), 1) if is_power and err_kwh_list else None,
            "metrics": metric_values(frame["actual"], frame["pred"], target=metric) if not frame.empty else metric_values(pd.Series(dtype=float), pd.Series(dtype=float), target=metric),
        }

        return {
            "point_id": pid,
            "point_name": str(pt["name"]) if pt else pid,
            "granularity": granularity,
            "target": target_str,
            "metric": metric,
            "horizon": horizon,
            "unit": unit,
            "has_data": has_data,
            "available_date_range": bounds,
            "summary": summary,
            "buckets": buckets,
            "generated_at": rt.now_iso(),
        }

    def build_stats_overview_payload(
        self,
        point_id: str = "P001",
        metric: str = "renewable_power_kw",
        horizon: str = "day_ahead",
    ) -> dict[str, object]:
        """构建「统计分析 · 大屏主页面」全景快照：同屏聚合 当日各时刻 + 当月各日 + 当年各月 三维对比。"""
        day_p = self.build_period_stats_payload(point_id, "day", None, metric, horizon)
        month_p = self.build_period_stats_payload(point_id, "month", None, metric, horizon)
        year_p = self.build_period_stats_payload(point_id, "year", None, metric, horizon)
        return {
            "point_id": day_p["point_id"],
            "point_name": day_p["point_name"],
            "metric": metric,
            "horizon": horizon,
            "unit": day_p["unit"],
            "day": day_p,
            "month": month_p,
            "year": year_p,
            "generated_at": self.rt.now_iso(),
        }

    def fetch_multi_source_nwp_now(
        self,
        point_id: str = "P008",
        horizon: str = "day_ahead",
        mode: str = "forecast",
        source_ids: list[str] | None = None,
    ) -> dict[str, object]:
        """手动触发多气象信源（Open-Meteo / Visual Crossing / Solcast / Meteoblue）历史或未来预报拉取并落库。"""
        rt = self.rt
        if horizon not in HORIZONS:
            raise ValueError(f"unsupported horizon: {horizon}")
        if mode not in {"forecast", "historical"}:
            raise ValueError("mode must be forecast or historical")
        pt = rt.point_record(point_id)
        if not pt:
            raise ValueError(f"unknown point_id: {point_id}")
        lat = float(pt.get("lat") if pt.get("lat") is not None else -74.9369)
        lon = float(pt.get("lon") if pt.get("lon") is not None else 163.7145)
        settings = rt.DB.get_settings()
        src_weights = settings.get("nwpWeights") if isinstance(settings.get("nwpWeights"), dict) else {}
        api_keys = settings.get("nwpApiKeys") if isinstance(settings.get("nwpApiKeys"), dict) else {}
        enabled = set(source_ids) if source_ids else {str(s["source_id"]) for s in rt.DB.list_nwp_sources() if s.get("enabled")}

        now_ts = pd.Timestamp(rt.now_dt()).floor("15min")
        steps = rt.horizon_count(horizon)
        if mode == "historical":
            end_ts = now_ts
            start_ts = end_ts - pd.Timedelta(minutes=15 * (steps - 1))
        else:
            start_ts = now_ts + pd.Timedelta(minutes=15)
            end_ts = start_ts + pd.Timedelta(minutes=15 * (steps - 1))
        grid = pd.date_range(start=start_ts, end=end_ts, freq="15min", tz="UTC")

        multi = MultiSourceNWPProvider(
            latitude=lat, longitude=lon,
            weights={k: float(v) for k, v in src_weights.items()},
            enabled_sources=enabled or None,
            api_keys={str(k): str(v) for k, v in api_keys.items() if v},
            timeout=5,
        )
        _, per_source_frames, errors = multi.fetch_multi(mode, start_ts, end_ts)

        issued = rt.now_iso()
        rows: list[dict[str, object]] = []
        source_status: dict[str, dict[str, object]] = {}
        for sid, df in per_source_frames.items():
            aligned = df.reindex(grid).interpolate(method="time").ffill().bfill()
            for ts, r in aligned.iterrows():
                rows.append({
                    "source_id": sid, "point_id": point_id, "issued_at_utc": issued,
                    "target_time_utc": ts.isoformat(), "horizon": horizon,
                    "wind_speed_mps": float(r["wind_speed_mps"]),
                    "temperature_c": float(r["temperature_c"]),
                    "solar_radiation_wm2": float(r["solar_radiation_wm2"]),
                    "quality_score": 0.95,
                })
            source_status[sid] = {"status": "live", "rows": len(aligned)}
        for sid, err in errors.items():
            source_status[sid] = {"status": "missing_key" if "api_key" in err else "offline_fallback", "detail": err}

        written = rt.DB.save_nwp_forecasts(rows) if rows else 0
        if written == 0:
            seed_multi_source_nwp_forecasts(rt.DB, rt.DATA)
        rt._HOT_CACHE.invalidate()
        return {
            "point_id": point_id, "horizon": horizon, "mode": mode, "rows_written": written,
            "live_sources": list(per_source_frames.keys()), "sources": source_status, "fetched_at": issued,
        }

    def build_overview_payload(
        self,
        scope: str = "system",
        domain: str = "all",
        point_id: str | None = None,
        object_id: str | None = None,
        sub_horizon: str | None = None,
    ) -> dict[str, object]:
        """构建系统与多尺度大屏聚合快照。"""
        rt = self.rt
        points = rt.DB.list_points()
        objects = rt.DB.list_objects(enabled_only=False)
        resolved_point = point_id or (points[0]["id"] if points else "P001")
        if object_id:
            obj = rt.DB.resolve_object(object_id)
            if obj:
                resolved_point = str(obj["point_id"])

        active_horizon = {
            "system": "day_ahead",
            "week_ahead": "week_ahead",
            "day_ahead": "day_ahead",
            "intraday": sub_horizon if sub_horizon in ("ultrashort", "hour_ahead") else "ultrashort",
        }.get(scope, "day_ahead")

        kind = resolve_domain_kind(domain, None)
        horizons_filter = None if scope == "system" else HORIZON_GROUPS.get(scope, (active_horizon,))

        modules_summary: dict[str, dict[str, object]] = {}
        for mod_key, default_h in (("week_ahead", "week_ahead"), ("day_ahead", "day_ahead"), ("intraday", sub_horizon if sub_horizon in ("ultrashort", "hour_ahead") else "ultrashort")):
            run_id, mod_rows = self.latest_dispatch_rows(resolved_point, default_h, object_id, None)
            mod_evals = rt.DB.list_evaluations(point_id=None, limit=20, horizons=HORIZON_GROUPS[mod_key])
            latest_eval = next((e for e in mod_evals if e["status"] == "success"), mod_evals[0] if mod_evals else None)
            mod_runs = rt.DB.list_runs(limit=10, horizons=HORIZON_GROUPS[mod_key])
            modules_summary[mod_key] = {
                "horizon": default_h, "run_id": run_id,
                "summary": summarize_dispatch_series(mod_rows),
                "latest_run": mod_runs[0] if mod_runs else None,
                "latest_evaluation": latest_eval, "run_count": len(mod_runs),
            }

        focus_run_id, focus_rows = self.latest_dispatch_rows(resolved_point, active_horizon, object_id, kind)
        recent_runs = rt.DB.list_runs(limit=24, horizons=horizons_filter, kind=kind)
        recent_evals = rt.DB.list_evaluations(limit=30, horizons=horizons_filter, kind=kind)
        schedules = rt.DB.list_schedules()
        scoped_schedules = [s for s in schedules if s["horizon"] in horizons_filter] if horizons_filter else schedules
        models = rt.DB.list_models(horizons=horizons_filter, target_kind=kind, limit=50)

        with rt.DB.connection() as conn:
            nwp_rows_cnt = conn.execute("SELECT COUNT(*) FROM nwp_forecasts").fetchone()[0]
            obs_rows_cnt = conn.execute("SELECT COUNT(*) FROM weather_observations").fetchone()[0]
            meas_rows_cnt = conn.execute("SELECT COUNT(*) FROM energy_measurements").fetchone()[0]
        nwp_sources = rt.DB.list_nwp_sources()
        obs_stations = rt.observation_summary(None)
        avg_obs_q = round(float(np.mean([float(s.get("quality") or 0) for s in obs_stations])), 1) if obs_stations else 100.0
        settings_now = rt.DB.get_settings()

        return {
            "scope": scope, "domain": domain, "point_id": resolved_point, "object_id": object_id,
            "active_horizon": active_horizon, "focus_run_id": focus_run_id,
            "focus_summary": summarize_dispatch_series(focus_rows), "series": focus_rows,
            "modules": modules_summary, "recent_runs": recent_runs, "recent_evaluations": recent_evals,
            "health": rt.DB.health(), "curtailment": rt.curtailment_summary(resolved_point),
            "nwp_sources": nwp_sources, "observations": rt.observation_summary(resolved_point),
            "data_sources": {
                "nwp_enabled": sum(1 for n in nwp_sources if n.get("enabled")),
                "nwp_total": len(nwp_sources),
                "nwp_cached_rows": int(nwp_rows_cnt),
                "micro_station_count": len(obs_stations),
                "micro_obs_rows": int(obs_rows_cnt),
                "micro_quality_pct": avg_obs_q,
                "history_meas_rows": int(meas_rows_cnt),
                "curtailment_policy": str(settings_now.get("curtailmentCleaningPolicy", "upper_envelope_filter")),
            },
            "counts": {
                "points_total": len(points), "points_enabled": sum(1 for p in points if p.get("enabled")),
                "objects_total": len(objects), "objects_enabled": sum(1 for o in objects if o.get("enabled")),
                "active_models": sum(1 for m in models if m.get("status") == "active"),
                "schedules_enabled": sum(1 for s in scoped_schedules if s.get("enabled")),
                "schedules_total": len(scoped_schedules),
                "pending_evaluations": sum(1 for e in recent_evals if e.get("status") == "pending"),
            },
            "time": rt.now_iso(),
        }
