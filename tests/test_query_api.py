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

    # 1. 三级大屏聚合接口（含上游三大数据源全景摘要）
    ov = json.load(urlopen(api + '/api/overview?scope=system&domain=all&point_id=P001'))
    assert ov['scope'] == 'system'
    assert set(ov['modules'].keys()) == {'week_ahead', 'day_ahead', 'intraday'}
    assert len(ov['series']) > 0
    assert ov['data_sources']['nwp_total'] >= 4
    assert ov['data_sources']['micro_station_count'] >= 2

    # 2. 调度标准输入直出接口（JSON 与 CSV，含 P10/P50/P90 与储能建议备用裕度）
    di = json.load(urlopen(api + '/api/dispatch-input?horizon=day_ahead&point_id=P001'))
    assert di['horizon'] == 'day_ahead'
    assert len(di['rows']) == 96
    assert 'renewable_power_kw' in di['rows'][0]
    assert 'net_load_kw' in di['rows'][0]
    assert 'storage_reserve_kw' in di['rows'][0]
    assert 'renewable_p10_kw' in di['rows'][0] and 'renewable_p90_kw' in di['rows'][0]
    csv_body = urlopen(api + '/api/dispatch-input?horizon=day_ahead&point_id=P001&format=csv').read().decode('utf-8-sig')
    assert 'renewable_power_kw' in csv_body.splitlines()[0]
    assert 'storage_reserve_kw' in csv_body.splitlines()[0]

    # 3. 同预测点多模型对比与加权平均融合发布（5 套算法含 GBDT）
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
    assert len(ens['models']) == 5
    assert any(m['strategy'] == 'gbdt_tree' for m in ens['models'])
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
        assert abs(float(resolved_w.tail(80)['temperature_c'].mean()) - (-26.0)) < 1e-6

        power_frame = module.load_power_training_frame('P004')
        assert len(power_frame) == 80
        assert abs(float(power_frame['wind_speed_mps'].mean()) - 14.2) < 1e-6
        assert abs(float(power_frame['temperature_c'].mean()) - (-26.0)) < 1e-6

        trained = module.train_model('P004', 'energy', 'day_ahead', 'offline', strategy='hybrid_ridge')
        assert trained['status'] == 'success'
        assert trained['metrics']['data_quality']['local_weather']['inherited_from'] == 'P009'
    finally:
        storage.DEFAULT_DB_PATH = orig_path


def test_multi_source_nwp_compare_and_fetch_api(api):
    """验证多源数值天气预报（4+1 公开 NWP + 多源加权融合 + 本地修正预测 + 实时天气）对比与配置接口。"""
    cmp_res = json.load(urlopen(api + '/api/nwp-compare?point_id=P008&horizon=day_ahead&metric=wind_speed_mps'))
    assert cmp_res['effective_weather_point_id'] == 'P008'
    assert cmp_res['unit'] == 'm/s'
    assert len(cmp_res['series']) >= 16
    row0 = cmp_res['series'][0]
    for key in ('actual', 'local_forecast', 'nwp_fused', 'openmeteo-icon', 'visual-crossing', 'solcast-solar', 'meteoblue-nems'):
        assert key in row0 and row0[key] is not None
    rank_ids = {r['id'] for r in cmp_res['rankings']}
    assert {'openmeteo-icon', 'visual-crossing', 'solcast-solar', 'meteoblue-nems', 'nwp_fused', 'local_forecast'}.issubset(rank_ids)

    sources = json.load(urlopen(api + '/api/nwp-sources'))['sources']
    by_id = {s['source_id']: s for s in sources}
    assert by_id['openmeteo-icon']['requires_key'] is False
    assert by_id['visual-crossing']['requires_key'] is True
    assert by_id['solcast-solar']['requires_key'] is True
    assert by_id['meteoblue-nems']['requires_key'] is True
    assert by_id['openmeteo-icon']['cached_rows'] > 0


def test_micro_weather_center_config_data_and_compare_api(api):
    """验证本地微气象配置中心：模型定义读写、本地观测数据展示及与多源 NWP 的同轴对比。"""
    from urllib.request import Request

    mw = json.load(urlopen(api + '/api/micro-weather?point_id=P008&horizon=day_ahead&metric=wind_speed_mps'))
    assert mw['point_id'] == 'P008'
    assert len(mw['stations']) >= 2
    assert len(mw['observations']) >= 16
    assert len(mw['compare_series']) >= 16
    assert 'local_model' in mw['compare_metrics']
    assert 'nwp_fused' in mw['compare_metrics']

    req = Request(
        api + '/api/micro-weather/config',
        data=json.dumps({
            'point_id': 'P008',
            'week_ahead_strategy': 'hybrid_ridge',
            'day_ahead_strategy': 'nonlinear_boost',
            'intraday_strategy': 'seasonal_persistence',
            'bias_window': 192,
            'fusion_method': 'ewma_blend',
            'qc_policy': 'strict_spike_filter',
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    saved = json.load(urlopen(req))
    assert saved['status'] == 'saved'
    assert saved['config']['bias_window'] == 192

    mw2 = json.load(urlopen(api + '/api/micro-weather?point_id=P008&horizon=day_ahead&metric=wind_speed_mps'))
    assert mw2['config']['bias_window'] == 192
    assert mw2['config']['fusion_method'] == 'ewma_blend'


def test_history_data_center_config_data_and_compare_api(api):
    """验证历史数据配置中心：去污清洗模型定义、历史数据展示及去污前后预测结果对比。"""
    from urllib.request import Request

    hc = json.load(urlopen(api + '/api/history-center?point_id=P001&horizon=day_ahead&metric=renewable_power_kw'))
    assert hc['point_id'] == 'P001'
    assert len(hc['history_rows']) >= 16
    assert len(hc['compare_series']) >= 16
    assert 'cleaned_model' in hc['compare_metrics']
    assert 'raw_model' in hc['compare_metrics']

    req = Request(
        api + '/api/history-center/config',
        data=json.dumps({
            'point_id': 'P001',
            'curtailment_policy': 'upper_envelope_filter',
            'envelope_quantile': 0.90,
            'drop_ratio': 0.55,
            'lookback_steps': 1344,
            'missing_fill': 'similar_day',
            'day_ahead_strategy': 'hybrid_ridge',
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    saved = json.load(urlopen(req))
    assert saved['status'] == 'saved'
    assert saved['config']['lookback_steps'] == 1344

    hc2 = json.load(urlopen(api + '/api/history-center?point_id=P001&horizon=day_ahead&metric=renewable_power_kw'))
    assert hc2['config']['lookback_steps'] == 1344
    assert hc2['config']['missing_fill'] == 'similar_day'


def test_daily_dashboard_today_and_tomorrow_api(api):
    """验证主页面全景大屏接口严格直读数据库：有记录日期返回真实指标，无记录空白日期严禁虚假造数。"""
    # 1. 查询种子库真实存在实测与预测记录的日期（2025-04-01）
    dd_real = json.load(urlopen(api + '/api/daily-dashboard?point_id=P001&day=today&date=2025-04-01'))
    assert dd_real['has_data'] is True
    assert len(dd_real['series']) == 96
    assert len(dd_real['stats']) == 7
    assert dd_real['available_date_range']['obs_min_date'] is not None
    assert dd_real['available_date_range']['obs_max_date'] is not None
    ren_stat = next(s for s in dd_real['stats'] if s['key'] == 'renewable_power_kw')
    assert ren_stat['avg'] is not None
    assert ren_stat['metrics']['pass_rate'] is not None
    assert dd_real['pass_rates']['renewable'] is not None

    # 2. 查询数据库中无数据的未来空白日期，必须严格返回空态（零虚假合成）
    for day in ('today', 'tomorrow'):
        dd_empty = json.load(urlopen(api + f'/api/daily-dashboard?point_id=P001&day={day}&date=2099-01-01'))
        assert dd_empty['day'] == day
        assert dd_empty['has_data'] is False
        assert len(dd_empty['series']) == 96
        assert all(row['renewable_actual'] is None and row['renewable_power_kw'] is None for row in dd_empty['series'])
        for grp in ('weather', 'renewable', 'load', 'overall'):
            assert dd_empty['pass_rates'][grp] is None


def test_period_stats_day_month_year_api(api):
    """验证按日/按月/按年周期统计严格直读三库：真实日期返回准确统计，无记录日期严禁伪造误差。"""
    # 1. 真实有数据的日/月/年
    day_res = json.load(urlopen(api + '/api/period-stats?point_id=P001&granularity=day&target=2025-04-01&metric=renewable_power_kw&horizon=day_ahead'))
    assert day_res['granularity'] == 'day'
    assert day_res['has_data'] is True
    assert len(day_res['buckets']) == 24
    assert day_res['summary']['metrics']['pass_rate'] is not None

    mon_res = json.load(urlopen(api + '/api/period-stats?point_id=P001&granularity=month&target=2025-04&metric=load_kw&horizon=day_ahead'))
    assert mon_res['granularity'] == 'month'
    assert mon_res['has_data'] is True
    assert len(mon_res['buckets']) == 30
    assert any(b['actual_kwh'] is not None for b in mon_res['buckets'])
    assert mon_res['summary']['actual_kwh'] is not None

    yr_res = json.load(urlopen(api + '/api/period-stats?point_id=P001&granularity=year&target=2025&metric=wind_speed_mps&horizon=week_ahead'))
    assert yr_res['granularity'] == 'year'
    assert yr_res['has_data'] is True
    assert len(yr_res['buckets']) == 12
    assert any(b['pass_rate'] is not None for b in yr_res['buckets'])

    # 2. 数据库中无数据的空白日期，严禁伪造任何数值或合格率
    empty_day = json.load(urlopen(api + '/api/period-stats?point_id=P001&granularity=day&target=2099-01-01&metric=renewable_power_kw&horizon=day_ahead'))
    assert empty_day['has_data'] is False
    assert empty_day['summary']['metrics']['pass_rate'] is None
    assert all(b['actual_avg'] is None and b['pred_avg'] is None and b['pass_rate'] is None for b in empty_day['buckets'])


def test_stats_overview_api(api):
    """验证统计分析大屏接口结构完整，且严格基于数据库真实数据（不伪造当前空白日期的合格率）。"""
    ov = json.load(urlopen(api + '/api/stats-overview?point_id=P001&metric=renewable_power_kw&horizon=day_ahead'))
    assert ov['point_id'] == 'P001'
    assert len(ov['day']['buckets']) == 24
    assert 28 <= len(ov['month']['buckets']) <= 31
    assert len(ov['year']['buckets']) == 12
    for key in ('day', 'month', 'year'):
        assert 'has_data' in ov[key]
        assert 'available_date_range' in ov[key]


def test_ensemble_tables_persistence_and_empty_date_strictness(api):
    """验证新建物理表 ensemble_weights / ensemble_comparisons 落库，且指定空白日期严禁虚假评价。"""
    from urllib.request import Request

    # 1. 指定空白日期做多模型对比，必须如实返回无数据，严禁回退或造假
    req_empty = Request(
        api + '/api/ensemble/compare',
        data=json.dumps({
            'point_id': 'P001',
            'horizon': 'day_ahead',
            'domain': 'renewable',
            'target_date': '2099-01-01',
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    empty_res = json.load(urlopen(req_empty))
    assert empty_res['has_data'] is False
    assert empty_res['models'] == []
    assert empty_res['ensemble']['metrics'].get('pass_rate') is None

    # 2. 指定库内有实测记录的日期做多模型对比与权重保存
    req_real = Request(
        api + '/api/ensemble/compare',
        data=json.dumps({
            'point_id': 'P001',
            'horizon': 'day_ahead',
            'domain': 'renewable',
            'target_date': '2025-04-06',
            'save_weights': True,
        }).encode('utf-8'),
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    real_res = json.load(urlopen(req_real))
    assert real_res['has_data'] is True
    assert real_res['target_date'] == '2025-04-06'
    assert len(real_res['models']) == 5
    assert real_res['ensemble']['metrics']['pass_rate'] is not None

    # 3. 验证评价记录接口支持 date 参数精确按日筛选
    eval_empty = json.load(urlopen(api + '/api/evaluations?point_id=P001&date=2099-01-01'))
    assert eval_empty['evaluations'] == []








