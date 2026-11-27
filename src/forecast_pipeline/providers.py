"""多信源公开数值天气预报（NWP）适配器（支持历史值与预测值统一规范化至 15 分钟 UTC）。

内置 4 大国际主流气象信源：
1. Open-Meteo (open-meteo.com)      — 免密钥，原生支持 15 分钟预测与历史归档
2. Visual Crossing (visualcrossing.com) — 历史+预测统一时间轴 API（需 API Key）
3. Solcast (solcast.com)            — 专业太阳辐射（GHI/DNI/DHI）与气象预测/实况（需 API Key）
4. Meteoblue (meteoblue.com)        — 多模式 15 分钟高精度预测与历史包（需 API Key）

并提供 MultiSourceNWPProvider 对多个可用信源执行权重归一化加权融合与故障自动降级。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, timezone
import json
import os
from typing import Any, Mapping
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import pandas as pd

from .schema import WEATHER_COLUMNS, to_15min


def _get_json(url: str, timeout: int = 15, headers: Mapping[str, str] | None = None) -> dict[str, Any]:
    req = Request(url, headers=dict(headers or {"User-Agent": "AntarcticForecastHMI/1.0"}))
    with urlopen(req, timeout=timeout) as response:  # noqa: S310 - URL is built from configured NWP endpoints
        return json.loads(response.read().decode("utf-8"))


def _utc_timestamp(value: str | date | pd.Timestamp) -> pd.Timestamp:
    timestamp = pd.Timestamp(value)
    if timestamp.tzinfo is None:
        timestamp = timestamp.tz_localize("UTC")
    return timestamp.tz_convert("UTC")


def _clip_range(frame: pd.DataFrame, start: str | date | None, end: str | date | None) -> pd.DataFrame:
    if frame.empty:
        return frame
    if start is not None:
        frame = frame.loc[_utc_timestamp(start):]
    if end is not None:
        frame = frame.loc[:_utc_timestamp(end)]
    return frame


@dataclass
class OpenMeteoProvider:
    """Open-Meteo 气象信源（open-meteo.com），支持历史归档与 15 分钟预报。"""

    latitude: float
    longitude: float
    timezone: str = "UTC"
    timeout: int = 10
    source_id: str = "openmeteo-icon"

    def _query(self, endpoint: str, params: dict[str, Any]) -> dict[str, Any]:
        query = urlencode({k: v for k, v in params.items() if v is not None})
        return _get_json(f"{endpoint}?{query}", timeout=self.timeout)

    @staticmethod
    def _frame(payload: dict[str, Any], section: str) -> pd.DataFrame:
        data = dict(payload[section])
        timestamp = pd.to_datetime(data.pop("time"), utc=True)
        frame = pd.DataFrame(data, index=timestamp)
        return frame.rename(
            columns={
                "wind_speed_10m": "wind_speed_mps",
                "temperature_2m": "temperature_c",
                "shortwave_radiation": "solar_radiation_wm2",
            }
        )

    def forecast(self, start: str | date | None = None, end: str | date | None = None) -> pd.DataFrame:
        params: dict[str, Any] = {
            "latitude": self.latitude,
            "longitude": self.longitude,
            "timezone": "UTC",
            "forecast_days": 16,
            "minutely_15": "temperature_2m,wind_speed_10m,shortwave_radiation",
            "hourly": "temperature_2m,wind_speed_10m,shortwave_radiation",
        }
        payload = self._query("https://api.open-meteo.com/v1/forecast", params)
        hourly = to_15min(self._frame(payload, "hourly"), timestamp_col="__unused__", timezone="UTC")
        if "minutely_15" in payload:
            fine = to_15min(self._frame(payload, "minutely_15"), timestamp_col="__unused__", timezone="UTC")
            frame = fine.combine_first(hourly)
        else:
            frame = hourly
        return _clip_range(frame, start, end)

    def historical(self, start: str | date, end: str | date) -> pd.DataFrame:
        params = {
            "latitude": self.latitude,
            "longitude": self.longitude,
            "start_date": str(start)[:10],
            "end_date": str(end)[:10],
            "timezone": "UTC",
            "hourly": "temperature_2m,wind_speed_10m,shortwave_radiation",
        }
        payload = self._query("https://archive-api.open-meteo.com/v1/archive", params)
        return to_15min(self._frame(payload, "hourly"), timestamp_col="__unused__", timezone="UTC")


@dataclass
class VisualCrossingProvider:
    """Visual Crossing 气象信源（visualcrossing.com），历史与预测统一 Timeline 接口。"""

    latitude: float
    longitude: float
    api_key: str | None = None
    timeout: int = 12
    source_id: str = "visual-crossing"

    def _key(self) -> str:
        return (self.api_key or os.environ.get("VISUAL_CROSSING_API_KEY") or "").strip()

    def _fetch_timeline(self, start_str: str, end_str: str) -> pd.DataFrame:
        key = self._key()
        if not key:
            raise ValueError("VISUAL_CROSSING_API_KEY not configured")
        url = (
            f"https://weather.visualcrossing.com/VisualCrossingWebServices/rest/services/timeline/"
            f"{self.latitude:.4f},{self.longitude:.4f}/{start_str}/{end_str}?"
            + urlencode({
                "unitGroup": "metric",
                "include": "hours",
                "elements": "datetimeEpoch,temp,windspeed,solarradiation",
                "key": key,
                "contentType": "json",
            })
        )
        payload = _get_json(url, timeout=self.timeout)
        rows = []
        for day in payload.get("days", []):
            for hr in day.get("hours", []):
                epoch = hr.get("datetimeEpoch")
                if epoch is None:
                    continue
                # Visual Crossing metric 风速单位为 km/h，换算为 m/s
                wspd_kmh = hr.get("windspeed")
                rows.append({
                    "timestamp": datetime.fromtimestamp(float(epoch), tz=timezone.utc),
                    "temperature_c": hr.get("temp"),
                    "wind_speed_mps": float(wspd_kmh) / 3.6 if wspd_kmh is not None else None,
                    "solar_radiation_wm2": hr.get("solarradiation"),
                })
        if not rows:
            return pd.DataFrame(columns=list(WEATHER_COLUMNS))
        return to_15min(pd.DataFrame(rows), timestamp_col="timestamp", timezone="UTC")

    def forecast(self, start: str | date | None = None, end: str | date | None = None) -> pd.DataFrame:
        s = _utc_timestamp(start).strftime("%Y-%m-%d") if start is not None else "today"
        e = _utc_timestamp(end).strftime("%Y-%m-%d") if end is not None else "next7days"
        return _clip_range(self._fetch_timeline(s, e), start, end)

    def historical(self, start: str | date, end: str | date) -> pd.DataFrame:
        return _clip_range(self._fetch_timeline(str(start)[:10], str(end)[:10]), start, end)


@dataclass
class SolcastProvider:
    """Solcast 太阳辐射与气象信源（solcast.com），支持预测（forecast）与实况历史（live）。"""

    latitude: float
    longitude: float
    api_key: str | None = None
    timeout: int = 12
    source_id: str = "solcast-solar"

    def _key(self) -> str:
        return (self.api_key or os.environ.get("SOLCAST_API_KEY") or "").strip()

    def _fetch(self, endpoint: str, list_key: str, hours: int = 168) -> pd.DataFrame:
        key = self._key()
        if not key:
            raise ValueError("SOLCAST_API_KEY not configured")
        params = urlencode({
            "latitude": f"{self.latitude:.4f}",
            "longitude": f"{self.longitude:.4f}",
            "period": "PT15M",
            "hours": hours,
            "output_parameters": "air_temp,wind_speed_10m,ghi",
            "format": "json",
            "api_key": key,
        })
        payload = _get_json(f"https://api.solcast.com.au/data/{endpoint}?{params}", timeout=self.timeout)
        rows = []
        for item in payload.get(list_key, []):
            ts = item.get("period_end")
            if not ts:
                continue
            rows.append({
                "timestamp": ts,
                "temperature_c": item.get("air_temp"),
                "wind_speed_mps": item.get("wind_speed_10m"),
                "solar_radiation_wm2": item.get("ghi"),
            })
        if not rows:
            return pd.DataFrame(columns=list(WEATHER_COLUMNS))
        return to_15min(pd.DataFrame(rows), timestamp_col="timestamp", timezone="UTC")

    def forecast(self, start: str | date | None = None, end: str | date | None = None) -> pd.DataFrame:
        return _clip_range(self._fetch("forecast/radiation_and_weather", "forecasts", hours=168), start, end)

    def historical(self, start: str | date, end: str | date) -> pd.DataFrame:
        return _clip_range(self._fetch("live/radiation_and_weather", "estimated_actuals", hours=168), start, end)


@dataclass
class MeteoblueProvider:
    """Meteoblue 数值天气预报信源（meteoblue.com），支持 15 分钟预报与历史包。"""

    latitude: float
    longitude: float
    api_key: str | None = None
    timeout: int = 12
    source_id: str = "meteoblue-nems"

    def _key(self) -> str:
        return (self.api_key or os.environ.get("METEOBLUE_API_KEY") or "").strip()

    def _fetch(self, package: str, extra: Mapping[str, Any] | None = None) -> pd.DataFrame:
        key = self._key()
        if not key:
            raise ValueError("METEOBLUE_API_KEY not configured")
        params: dict[str, Any] = {
            "lat": f"{self.latitude:.4f}",
            "lon": f"{self.longitude:.4f}",
            "apikey": key,
            "tz": "UTC",
            "format": "json",
            **(extra or {}),
        }
        payload = _get_json(f"https://my.meteoblue.com/packages/{package}?{urlencode(params)}", timeout=self.timeout)
        section = payload.get("data_15min") or payload.get("data_1h") or {}
        times = section.get("time") or []
        if not times:
            return pd.DataFrame(columns=list(WEATHER_COLUMNS))
        frame = pd.DataFrame(
            {
                "timestamp": times,
                "temperature_c": section.get("temperature"),
                "wind_speed_mps": section.get("windspeed"),
                "solar_radiation_wm2": section.get("ghi_instant") or section.get("ghi_backwards") or section.get("shortwave_radiation"),
            }
        )
        return to_15min(frame, timestamp_col="timestamp", timezone="UTC")

    def forecast(self, start: str | date | None = None, end: str | date | None = None) -> pd.DataFrame:
        return _clip_range(self._fetch("basic-15min_solar-15min"), start, end)

    def historical(self, start: str | date, end: str | date) -> pd.DataFrame:
        return _clip_range(self._fetch("historybasic-1h_historysolar-1h", {"startdate": str(start)[:10], "enddate": str(end)[:10]}), start, end)


@dataclass
class MultiSourceNWPProvider:
    """多气象信源加权融合器：聚合 Open-Meteo / Visual Crossing / Solcast / Meteoblue 历史与预测。"""

    latitude: float
    longitude: float
    weights: dict[str, float] = field(
        default_factory=lambda: {
            "openmeteo-icon": 0.35,
            "visual-crossing": 0.20,
            "solcast-solar": 0.25,
            "meteoblue-nems": 0.20,
        }
    )
    enabled_sources: set[str] | None = None
    api_keys: dict[str, str] = field(default_factory=dict)
    timeout: int = 8

    def build_providers(self) -> dict[str, Any]:
        all_providers: dict[str, Any] = {
            "openmeteo-icon": OpenMeteoProvider(self.latitude, self.longitude, timeout=self.timeout),
            "visual-crossing": VisualCrossingProvider(self.latitude, self.longitude, api_key=self.api_keys.get("visual-crossing"), timeout=self.timeout),
            "solcast-solar": SolcastProvider(self.latitude, self.longitude, api_key=self.api_keys.get("solcast-solar"), timeout=self.timeout),
            "meteoblue-nems": MeteoblueProvider(self.latitude, self.longitude, api_key=self.api_keys.get("meteoblue-nems"), timeout=self.timeout),
        }
        if self.enabled_sources is None:
            return all_providers
        return {k: v for k, v in all_providers.items() if k in self.enabled_sources}

    def fetch_multi(
        self,
        mode: str,
        start: str | date | None = None,
        end: str | date | None = None,
    ) -> tuple[pd.DataFrame, dict[str, pd.DataFrame], dict[str, str]]:
        """并行/顺序尝试全部启用信源，返回 (加权融合DataFrame, 各信源DataFrame, 失败原因字典)。"""
        per_source: dict[str, pd.DataFrame] = {}
        errors: dict[str, str] = {}
        for sid, provider in self.build_providers().items():
            try:
                df = provider.forecast(start, end) if mode == "forecast" else provider.historical(start, end)
                if not df.empty:
                    per_source[sid] = df
            except Exception as exc:
                errors[sid] = str(exc)

        if not per_source:
            return pd.DataFrame(columns=list(WEATHER_COLUMNS)), per_source, errors

        union_index = sorted(set().union(*(df.index for df in per_source.values())))
        idx = pd.DatetimeIndex(union_index, tz="UTC")
        fused = pd.DataFrame(index=idx, columns=list(WEATHER_COLUMNS), dtype=float)
        for col in WEATHER_COLUMNS:
            num_acc = pd.Series(0.0, index=idx)
            den_acc = pd.Series(0.0, index=idx)
            for sid, df in per_source.items():
                if col not in df.columns:
                    continue
                w = max(0.01, float(self.weights.get(sid, 0.25)))
                s = pd.to_numeric(df[col], errors="coerce").reindex(idx)
                valid = s.notna()
                num_acc = num_acc + s.fillna(0.0) * w
                den_acc = den_acc + valid.astype(float) * w
            fused[col] = num_acc.where(den_acc > 0) / den_acc.where(den_acc > 0)
        return fused.interpolate(method="time", limit=8).ffill().bfill(), per_source, errors
