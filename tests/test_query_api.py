import importlib.util
import json
import threading
from pathlib import Path
from urllib.request import urlopen
from urllib.error import HTTPError

import pandas as pd
import pytest
from forecast_pipeline import storage


@pytest.fixture
def api(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, 'DEFAULT_DB_PATH', tmp_path / 'forecast.db')
    spec = importlib.util.spec_from_file_location('isolated_forecast_web', Path(__file__).parents[1] / 'scripts/serve_web.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.DB.create_run('QUERY-OLD', 'P002', 'weather', 'hour_ahead', object_id='OBJ-WIND-P002-U01')
    module.DB.save_forecast_rows('QUERY-OLD', 'P002', 'hour_ahead', [{'timestamp':'2026-01-01T00:00:00Z','wind_speed_mps':3}], kind='weather')
    module.DB.create_run('QUERY-NEW', 'P002', 'energy', 'hour_ahead', object_id='OBJ-WIND-P002')
    module.DB.save_forecast_rows('QUERY-NEW', 'P002', 'hour_ahead', [{'timestamp':'2026-01-01T00:00:00Z','wind_power_kw':99}], kind='energy')
    module.DB.save_energy_measurements([{'point_id':'P002','timestamp_utc':'2026-01-01T00:00:00Z','pv_power_kw':10,'pv_available_power_kw':20,'source':'test'}])
    module.DB.save_energy_measurements([{'point_id':'P002','timestamp_utc':'2026-01-01T00:15:00Z','pv_power_kw':10,'pv_available_power_kw':20,'pv_curtailment_kw':10,'source':'local'}])
    server = module.ThreadingHTTPServer(('127.0.0.1', 0), module.Handler)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    yield f'http://127.0.0.1:{server.server_port}'
    server.shutdown(); server.server_close(); worker.join()


def test_exact_query_derives_object_horizon_and_rejects_conflict(api):
    result = json.load(urlopen(api + '/api/forecast?run_id=QUERY-OLD'))
    assert result['point_id'] == 'P002'
    assert result['object_id'] == 'OBJ-WIND-P002-U01'
    assert result['horizon'] == 'hour_ahead'
    assert result['run']['run_id'] == 'QUERY-OLD'
    assert result['run']['forecast_kind'] == 'weather'
    assert result['rows'][0]['wind_speed_mps'] == 3
    with pytest.raises(HTTPError) as error:
        urlopen(api + '/api/forecast?run_id=QUERY-OLD&horizon=week_ahead')
    assert error.value.code == 400


def test_weather_query_returns_weather_run_when_energy_is_newer(api):
    result = json.load(urlopen(api + '/api/forecast?point_id=P002&horizon=hour_ahead&kind=weather'))
    assert result['run_id'] == 'QUERY-OLD'
    assert result['run']['status'] == 'success'
    assert result['object_id'] == 'OBJ-WIND-P002-U01'
    assert result['rows'][0]['wind_speed_mps'] == 3


def test_legacy_point_runs_can_return_to_latest_results(api):
    result = json.load(urlopen(api + '/api/forecast?object_id=P001&horizon=week_ahead&kind=energy'))
    assert result['run_id'] == 'SEED-WEEK-AHEAD'
    assert result['object_id'] == 'P001'
    assert len(result['rows']) == 672
    exact = json.load(urlopen(api + '/api/forecast?run_id=SEED-WEEK-AHEAD&object_id=P001'))
    assert exact['rows'] == result['rows']


def test_test_source_curtailment_is_reported_as_unknown(api):
    result = json.load(urlopen(api + '/api/curtailment-summary?point_id=P002'))
    assert result['known'] is False
    assert result['curtailment_samples'] == 0
    assert result['unknown_samples'] == 2
    assert result['pv_loss_kw'] is None
    assert result['first_confirmed_at'] is None
    assert result['last_confirmed_at'] is None


def test_unconfirmed_available_power_stays_out_of_training_frame(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, 'DEFAULT_DB_PATH', tmp_path / 'forecast.db')
    spec = importlib.util.spec_from_file_location('unconfirmed_training_web', Path(__file__).parents[1] / 'scripts/serve_web.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.DB.save_energy_measurements([{
        'point_id': 'P002',
        'timestamp_utc': '2026-01-01T00:00:00Z',
        'pv_power_kw': 10,
        'pv_available_power_kw': 20,
        'source': 'local',
    }])
    frame = module.load_energy_observation_frame('P002')
    assert frame.iloc[0]['pv_power_kw'] == 10
    prepared, quality = module.prepare_power_training_frame(pd.DataFrame([{
        'timestamp': '2026-01-01T00:00:00Z',
        'source': 'local',
        'pv_power_kw': 10,
        'pv_available_power_kw': 20,
        'curtailment_flag': 0,
    }]))
    assert prepared.iloc[0]['pv_power_kw'] == 10
    assert quality == {'curtailment_samples': 0, 'adjusted_samples': 0}


def test_measurement_api_applies_sql_time_bounds(api):
    result = json.load(urlopen(api + '/api/energy-measurements?point_id=P002&limit=20&start=2026-01-01T00:15:00Z&end=2026-01-01T00:15:00Z'))
    assert result['count'] == 1
    assert result['measurements'][0]['timestamp_utc'] == '2026-01-01T00:15:00Z'


def test_invalid_measurement_time_range_is_rejected(api):
    with pytest.raises(HTTPError) as error:
        urlopen(api + '/api/energy-measurements?point_id=P002&start=2026-01-02T00:00:00Z&end=2026-01-01T00:00:00Z')
    assert error.value.code == 400


def test_overview_dispatch_input_and_weighted_ensemble_api(api):
    from urllib.request import Request

    # 1. 三级大屏聚合接口
    ov = json.load(urlopen(api + '/api/overview?scope=system&domain=all&point_id=P001'))
    assert ov['scope'] == 'system'
    assert set(ov['modules'].keys()) == {'week_ahead', 'day_ahead', 'intraday'}
    assert len(ov['series']) > 0

    # 2. 调度标准输入直出接口（JSON 与 CSV）
    di = json.load(urlopen(api + '/api/dispatch-input?horizon=day_ahead&point_id=P001'))
    assert di['horizon'] == 'day_ahead'
    assert len(di['rows']) == 96
    assert 'renewable_power_kw' in di['rows'][0]
    assert 'net_load_kw' in di['rows'][0]
    csv_body = urlopen(api + '/api/dispatch-input?horizon=day_ahead&point_id=P001&format=csv').read().decode('utf-8-sig')
    assert 'renewable_power_kw' in csv_body.splitlines()[0]

    # 3. 同预测点多模型对比与加权平均融合发布
    req = Request(
        api + '/api/ensemble/compare',
        data=json.dumps({
            'point_id': 'P001',
            'horizon': 'day_ahead',
            'domain': 'renewable',
            'save_weights': True,
            'publish_ensemble': True,
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    ens = json.load(urlopen(req))
    assert len(ens['models']) == 4
    assert abs(sum(ens['weights'].values()) - 1.0) < 0.02
    assert ens['published_run_id'].startswith('ENS-')
    assert len(ens['ensemble']['series']) == 96
    assert len(ens['validation_scatter']) > 0

    # 4. 实时监视四线对比与 8 种时间维度接口
    for mode, val in [
        ('now', ''),
        ('today', ''),
        ('this_month', ''),
        ('this_year', ''),
        ('at_time', '2026-11-27T12:00:00Z'),
        ('date', '2026-11-27'),
        ('month', '2026-11'),
        ('year', '2026'),
    ]:
        qs = f'point_id=P001&metric=renewable_power_kw&window_mode={mode}' + (f'&target_value={val}' if val else '')
        mon = json.load(urlopen(api + '/api/realtime-monitor?' + qs))
        assert mon['window_mode'] == mode
        assert set(mon['metrics'].keys()) == {'week_ahead', 'day_ahead', 'intraday'}
        assert len(mon['series']) > 0
        row0 = mon['series'][0]
        assert {'actual', 'week_ahead', 'day_ahead', 'intraday'}.issubset(row0.keys())

    # 5. 验证 4 大公开气象信源（Open-Meteo / Visual Crossing / Solcast / Meteoblue）预置完整
    nwp_sources = json.load(urlopen(api + '/api/nwp-sources'))['sources']
    source_ids = {s['source_id'] for s in nwp_sources}
    assert {'openmeteo-icon', 'visual-crossing', 'solcast-solar', 'meteoblue-nems'}.issubset(source_ids)


def test_linked_weather_observations_inherited_for_power_training(tmp_path, monkeypatch=None):
    """验证单机/负荷点位无自有微气象时，训练自动继承其绑定气象点(weather_point_id)的本地微气象历史。"""
    import pandas as pd

    orig_path = storage.DEFAULT_DB_PATH
    storage.DEFAULT_DB_PATH = tmp_path / 'linked_weather.db'
    try:
        spec = importlib.util.spec_from_file_location('linked_weather_web', Path(__file__).parents[1] / 'scripts/serve_web.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)

        # 向独立气象点 P009（P004 绑定的恩克斯堡北坡测风塔）写入独特特征值，P004 自身不写入微气象
        times = pd.date_range('2026-02-01T00:00:00Z', periods=80, freq='15min')
        module.DB.save_weather_observations([
            {
                'point_id': 'P009',
                'timestamp_utc': ts.isoformat(),
                'wind_speed_mps': 14.2,
                'temperature_c': -26.0,
                'solar_radiation_wm2': 320.0,
                'source': 'local_aws',
            }
            for ts in times
        ])
        module.DB.save_energy_measurements([
            {
                'point_id': 'P004',
                'timestamp_utc': ts.isoformat(),
                'pv_power_kw': 0.0,
                'wind_power_kw': 38.5 + (i % 5) * 0.4,
                'load_kw': 45.0,
                'source': 'scada',
            }
            for i, ts in enumerate(times)
        ])

        resolved_w, meta = module.resolve_weather_observation_frame('P004')
        assert not resolved_w.empty
        assert meta['inherited_from'] == 'P009'
        assert abs(float(resolved_w['temperature_c'].mean()) - (-26.0)) < 1e-6

        power_frame = module.load_power_training_frame('P004')
        assert len(power_frame) == 80
        assert abs(float(power_frame['wind_speed_mps'].mean()) - 14.2) < 1e-6
        assert abs(float(power_frame['temperature_c'].mean()) - (-26.0)) < 1e-6

        trained = module.train_model('P004', 'energy', 'day_ahead', 'offline', strategy='hybrid_ridge')
        assert trained['status'] == 'success'
        assert trained['metrics']['data_quality']['local_weather']['inherited_from'] == 'P009'
    finally:
        storage.DEFAULT_DB_PATH = orig_path


