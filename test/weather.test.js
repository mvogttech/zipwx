import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { formatForecast, getForecast } from '../lib/weather.js';
import { cachedFetch } from '../lib/cache.js';

const address = { places: [{ latitude: '42.35761', longitude: '-71.0684', 'place name': 'Boston', 'state abbreviation': 'MA' }] };
const url = 'https://api.weather.gov/gridpoints/BOX/1,2/forecast';
const point = { properties: {
  forecast: url, forecastHourly: url + '/hourly', timeZone: 'America/New_York',
  astronomicalData: { sunrise: '2026-12-01T11:54:00Z', sunset: '2026-12-01T21:13:00Z' }
} };
const period = { name: 'Tonight', temperature: 0, temperatureUnit: 'F', windDirection: 'NW', windSpeed: '5 mph', shortForecast: 'Mostly clear' };

function responses(...items) {
  return async () => {
    assert.ok(items.length, 'unexpected request');
    const item = items.shift();
    return item instanceof Response ? item : Response.json(item);
  };
}

test('resolves a leading-zero ZIP and formats wide and narrow terminals', async () => {
  const urls = [];
  const next = responses(address, point, { properties: { periods: [period, { name: 'Tomorrow' }] } });
  const result = await getForecast('02108', (request, options) => {
    urls.push(request);
    assert.ok(options.signal instanceof AbortSignal);
    return next();
  });
  assert.deepEqual(urls, ['https://api.zippopotam.us/us/02108', 'https://api.weather.gov/points/42.3576,-71.0684', url]);
  assert.equal(result.location.zip, '02108');
  assert.deepEqual(result.periods[0].temperature, { value: 0, unit: 'F' });
  assert.equal(result.periods[1].temperature, null);
  assert.match(formatForecast(result), /Period +Temp +Wind +Precip +Summary/);
  assert.match(formatForecast(result, 30), /Tonight\nTemp 0°F  Wind NW 5 mph  Precip —\nMostly clear/);
});

test('detail shows local solar times, forecast update, zero precipitation and the narrative', async () => {
  const forecast = { properties: { updateTime: '2026-12-02T02:15:00Z', periods: [{
    ...period, probabilityOfPrecipitation: { value: 0 }, detailedForecast: 'Clear until midnight.'
  }] } };
  const result = await getForecast('02108', responses(address, point, forecast), { detail: true }, () => Date.parse('2026-12-01T18:00:00Z'));
  const output = formatForecast(result, Infinity, true);
  assert.match(output, /Sunrise 6:54 AM EST  Sunset 4:13 PM EST\nUpdated Dec 1, 9:15 PM EST/);
  assert.match(output, /Precip 0%\nClear until midnight\./);
});

test('hourly uses its own endpoint and distinguishes repeated local hours across DST', async () => {
  const hour = { ...period, name: '', startTime: '2026-11-01T05:00:00Z', endTime: '2026-11-01T06:00:00Z',
    relativeHumidity: { value: 0 }, dewpoint: { unitCode: 'wmoUnit:degC', value: -5 },
    probabilityOfPrecipitation: { value: 40 }, detailedForecast: '' };
  const forecast = { properties: { periods: [hour, { ...hour, startTime: '2026-11-01T06:00:00Z', endTime: '2026-11-01T07:00:00Z',
    relativeHumidity: { value: null }, dewpoint: null }] } };
  const urls = [];
  const next = responses(address, point, forecast);
  const result = await getForecast('02108', request => {
    urls.push(request);
    return next();
  }, { hourly: true, detail: true }, () => Date.parse(hour.startTime));
  assert.deepEqual(urls.slice(2), [url + '/hourly']);
  const output = formatForecast(result, Infinity, true);
  assert.match(output, /Nov 1, 1:00 AM EDT/);
  assert.match(output, /Nov 1, 1:00 AM EST/);
  assert.match(output, /Precip 40%  Humidity 0%  Dew point 23°F\nMostly clear/);
  assert.match(output, /Humidity —  Dew point —/);
});

test('--hours selects the hourly feed and limits the structured report before formatting', async () => {
  const hour = { ...period, startTime: '2026-12-01T08:00:00-05:00', endTime: '2026-12-01T09:00:00-05:00', windSpeed: '5 to 10 mph',
    probabilityOfPrecipitation: { value: 0 } };
  const next = responses(address, point, { properties: { periods: [hour, hour] } });
  const urls = [];
  const result = await getForecast('02108', url => { urls.push(url); return next(); }, { hours: 1 }, () => Date.parse(hour.startTime));
  assert.equal(urls.at(-1), point.properties.forecastHourly);
  assert.equal(result.periods.length, 1);
  const [reading] = JSON.parse(JSON.stringify(result)).periods;
  assert.equal(reading.startTime, hour.startTime);
  assert.equal(reading.precipitationPercent, 0);
  assert.equal(reading.humidityPercent, null);
  assert.equal(reading.windMinMph, 5);
  assert.equal(reading.windMaxMph, 10);
});

test('current conditions try the next station on a missing observation and retain calm wind', async () => {
  const stations = { features: ['A', 'B'].map(id => ({ properties: { stationIdentifier: id, name: 'Station ' + id } })) };
  const observation = { properties: { timestamp: '2026-12-01T17:00:00Z', textDescription: 'Clear',
    temperature: { value: 0, unitCode: 'wmoUnit:degC' }, windSpeed: { value: 0, unitCode: 'wmoUnit:km_h-1' } } };
  const next = responses(address, { properties: { ...point.properties, observationStations: url + '/stations' } },
    stations, new Response(null, { status: 404 }), observation);
  const result = await getForecast('02108', next, { now: true }, () => Date.parse('2026-12-01T17:15:00Z'));
  assert.equal(result.observation.stationId, 'B');
  assert.equal(result.observation.windMph, 0);
  assert.match(formatForecast(result), /Station B \(B\)\nObserved Dec 1, 12:00 PM EST\n\nClear  32°F  Wind 0 mph/);
});

function forecastHours(start, count) {
  const instant = i => new Date(Date.parse(start) + i * 3_600_000).toISOString();
  return Array.from({ length: count }, (_, i) => ({ startTime: instant(i), endTime: instant(i + 1),
    temperature: i % 2 ? 30 : 50, temperatureUnit: 'F' }));
}

test('territory ZIPs resolve through their provider regions with postal abbreviations', async () => {
  for (const [zip, region] of [['00901', 'pr'], ['00601', 'pr'], ['00802', 'vi'], ['96799', 'as'], ['96913', 'gu'], ['96950', 'mp']]) {
    const next = responses({ places: [{ latitude: '18.4659', longitude: '-66.1036', 'place name': 'Example', 'state abbreviation': '72' }] },
      point, { properties: { periods: [period] } });
    const urls = [];
    const report = await getForecast(zip, url => { urls.push(url); return next(); });
    assert.equal(urls[0], `https://api.zippopotam.us/${region}/${zip}`);
    assert.equal(report.location.state, region.toUpperCase());
  }
});

test('solar times follow the selected ZIP-local date, including cache reuse after midnight', async () => {
  const forecast = { properties: { periods: ['2026-12-01', '2026-12-02'].map(date => ({
    ...period, startTime: date + 'T12:00:00-05:00' })) } };
  const get = (day, time) => getForecast('02108', responses(address, point, forecast), { day }, () => Date.parse(time));
  const today = await get('today', '2026-12-02T04:59:00Z');
  assert.equal(today.sunset, point.properties.astronomicalData.sunset);
  for (const report of [await get('tomorrow', '2026-12-02T04:59:00Z'), await get(undefined, '2026-12-02T05:01:00Z')]) {
    assert.equal(report.sunrise, null);
    assert.equal(report.sunset, null);
    assert.doesNotMatch(formatForecast(report), /Sunrise|Sunset/);
  }
});

test('prefer a nearby fresh observation and mark the newest stale fallback', async () => {
  const ids = ['A', 'B', 'C'];
  const stations = { features: ids.map(id => ({ properties: { stationIdentifier: id } })) };
  const get = times => getForecast('02108', responses(address, { properties: { ...point.properties, observationStations: url + '/stations' } },
    stations, ...times.map(time => ({ properties: { timestamp: '2026-12-01T' + time + ':00Z', textDescription: 'Clear' } }))),
    { now: true }, () => Date.parse('2026-12-01T18:00:00Z'));
  const fresh = await get(['12:00', '14:00', '17:50']);
  assert.equal(fresh.observation.stationId, 'C');
  assert.equal(fresh.observation.stale, false);
  const stale = await get(['12:00', '15:00', '11:00']);
  assert.equal(stale.observation.stationId, 'B');
  assert.equal(stale.observation.stale, true);
  for (const compact of [true, false]) assert.match(formatForecast(stale, Infinity, false, compact), /stale/);
});

test('missing and invalid time zones suppress solar values in JSON and text', async () => {
  for (const timeZone of [undefined, 'Invalid/Zone']) {
    const pointWithoutZone = { properties: { ...point.properties, timeZone } };
    const report = await getForecast('02108', responses(address, pointWithoutZone, { properties: { periods: [period] } }));
    const json = JSON.parse(JSON.stringify(report));
    assert.equal(json.sunrise, null);
    assert.equal(json.sunset, null);
    assert.doesNotMatch(formatForecast(report), /Sunrise|Sunset/);
  }
});

test('station lookup skips gone stations and stops on a rate limit in any position', async () => {
  const stations = { features: ['A', 'B', 'C'].map(id => ({ properties: { stationIdentifier: id } })) };
  const time = Date.parse('2026-12-01T18:00:00Z');
  const reading = age => ({ properties: { timestamp: new Date(time - age).toISOString(), textDescription: 'Clear' } });
  async function lookup(items, urls) {
    const next = responses(address, { properties: { ...point.properties, observationStations: url + '/stations' } }, stations, ...items);
    return getForecast('02108', request => { urls.push(request); return next(); }, { now: true }, () => time);
  }
  const result = await lookup([new Response(null, { status: 410 }), reading(60_000)], []);
  assert.equal(result.observation.stationId, 'B');
  for (const prior of [[], [reading(86_400_000)]]) {
    const urls = [];
    await assert.rejects(lookup([...prior, new Response(null, { status: 429 }), reading(60_000)], urls), { status: 429 });
    assert.equal(urls.length, 4 + prior.length);
  }
});

test('real CLI resolves ZIPWX_ZIP and prints matched metric HDD totals offline', async t => {
  const cache = await mkdtemp(join(tmpdir(), 'zipwx-cli-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const id = 'USW00014739';
  const fixtures = {
    'api.zippopotam.us/us/02108': address,
    'api.weather.gov/points/42.3576,-71.0684': point,
    'api.weather.gov/gridpoints/BOX/1,2/forecast/hourly': { properties: { periods: forecastHours('2026-12-01T05:00:00Z', 24) } },
    'www.ncei.noaa.gov/access/services/search/v1/data': { results: [{ centroid: [-71, 42], stations: [{ id, name: 'Boston' }] }] },
    'www.ncei.noaa.gov/access/services/data/v1': [{ STATION: id, DATE: '2025-12-01', TMAX: '60', TMIN: '40' }]
  };
  const preload = `const fixtures = ${JSON.stringify(fixtures)};
    globalThis.fetch = async input => {
      const url = new URL(input);
      const data = fixtures[url.host + url.pathname];
      if (!data) throw Error('Unexpected URL ' + input);
      return Response.json(data);
    };`;
  const bin = fileURLToPath(new URL('../bin/zipwx.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload),
    bin, '--hdd', '--yoy', '--metric', '--json'], { encoding: 'utf8',
    env: { ...process.env, LOCALAPPDATA: cache, XDG_CACHE_HOME: cache, ZIPWX_ZIP: '02108' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(report.location.zip, '02108');
  assert.equal(report.mode, 'hdd');
  assert.equal(report.unit, '°C·days');
  assert.equal(report.station.id, id);
  assert.equal(report.matchedDays, 1);
  assert.equal(report.totals.forecastHdd, 25 * 5 / 9);
  assert.equal(report.totals.observedHdd, 15 * 5 / 9);
});

async function hddReport(periods, metric = false) {
  const urls = [];
  const next = responses(address, point, { properties: { periods } });
  const report = await getForecast('02108', url => { urls.push(url); return next(); }, { hdd: true, metric });
  assert.equal(urls.at(-1), point.properties.forecastHourly);
  return report;
}

test('hourly views advance across the hour boundary using one cached forecast; HDD retains the full day', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zipwx-hour-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const periods = forecastHours('2026-12-01T05:00:00Z', 24);
  const hourlyUrl = point.properties.forecastHourly;
  const bodies = new Map([
    ['https://api.zippopotam.us/us/02108', address], ['https://api.weather.gov/points/42.3576,-71.0684', point],
    [hourlyUrl, { properties: { periods } }]
  ]);
  let now = Date.parse(periods[0].endTime) - 1;
  let hourlyRequests = 0;
  const clock = () => now;
  const fetcher = async url => {
    if (url === hourlyUrl) hourlyRequests++;
    return Response.json(bodies.get(url), { headers: { 'cache-control': 'max-age=7200' } });
  };
  const get = options => getForecast('02108', cachedFetch({ fetcher, directory, clock, jsonOnly: true }), options, clock);
  assert.equal((await get({ hours: 1 })).periods[0].startTime, periods[0].startTime);
  now++;
  const limited = await get({ hours: 1 });
  assert.deepEqual(limited.periods.map(p => p.startTime), [periods[1].startTime]);
  const full = await get({ hourly: true });
  assert.equal(full.periods.length, 23);
  assert.match(formatForecast(full, Infinity, false, true), /1:00 AM EST/);
  assert.equal((await get({ hdd: true })).completeDays, 1);
  assert.equal(hourlyRequests, 1);
  now = Date.parse(periods.at(-1).endTime);
  await assert.rejects(get({ hours: 1 }), /No upcoming hourly forecast/);
});

for (const [start, hours] of [['2026-03-08T05:00:00Z', 23], ['2026-11-01T04:00:00Z', 25]]) {
  test(`HDD counts the complete ${hours}-hour local day and excludes its partial neighbors`, async () => {
    const periods = forecastHours(new Date(Date.parse(start) - 3_600_000).toISOString(), hours + 2);
    const report = await hddReport(periods);
    assert.deepEqual(report.days.map(d => d.hdd), [null, 25, null]);
    assert.deepEqual(report.days.map(d => d.coveredHours), [1, hours, 1]);
    assert.equal(report.days[1].expectedHours, hours);
    assert.equal(report.days[1].mean, 40);
    assert.equal(report.total, 25);
    assert.equal(report.completeDays, 1);
    const metric = JSON.parse(JSON.stringify(await hddReport(periods, true)));
    assert.equal(metric.baseTemperature, (65 - 32) * 5 / 9);
    assert.equal(metric.total, 25 * 5 / 9);
    assert.match(formatForecast(metric), /13.9 °C·days across 1 complete day/);
  });
}

test('HDD keeps missing coverage distinct from a complete zero-HDD day', async () => {
  const hours = forecastHours('2026-12-01T05:00:00Z', 24);
  const warm = await hddReport(hours.map(p => ({ ...p, temperature: 75 })));
  assert.equal(warm.total, 0);
  assert.equal(warm.days[0].hdd, 0);
  hours.splice(5, 1);
  hours.push(hours[0]);
  hours[2].temperature = null;
  const partial = await hddReport(hours);
  assert.equal(partial.days[0].coveredHours, 21);
  assert.equal(partial.total, null);
  assert.equal(partial.completeDays, 0);
  assert.match(formatForecast(partial), /21\/24 hours \(partial\)/);
});

test('alerts follow pagination and render local expiry', async () => {
  const nextUrl = 'https://api.weather.gov/alerts?cursor=example';
  const next = responses(address, point, { features: [], pagination: { next: nextUrl } },
    { features: [{ properties: { event: 'Flood Watch', expires: '2026-12-01T18:00:00Z' } }] });
  const urls = [];
  const result = await getForecast('02108', url => { urls.push(url); return next(); }, { alerts: true });
  assert.deepEqual(urls.slice(2), ['https://api.weather.gov/alerts?active=true&point=42.3576,-71.0684', nextUrl]);
  assert.match(formatForecast(result), /Flood Watch\nExpires Dec 1, 1:00 PM EST/);
});

test('daily groups by ZIP-local date with a night-only first day and distinct peak precip', async () => {
  const dated = (startTime, isDaytime, temperature, chance) => ({ ...period, startTime, isDaytime, temperature,
    probabilityOfPrecipitation: { value: chance } });
  const periods = [dated('2026-12-02T00:00:00Z', false, 31, null), dated('2026-12-02T12:00:00Z', true, 45, 0),
    dated('2026-12-03T00:00:00Z', false, 29, 70)];
  const result = await getForecast('02108', responses(address, point, { properties: { periods } }), { daily: true });
  assert.deepEqual(result.days.map(d => [d.date, d.high?.value, d.low?.value, d.peakPrecipitationPercent]),
    [['2026-12-01', undefined, 31, null], ['2026-12-02', 45, 29, 70]]);
  assert.match(formatForecast(result), /Peak precip/);
  assert.match(formatForecast(result, 20, false, true), /^Boston, MA 02108 · 2026-12-01 · High — · Low 31°F[^\n]+$/);
});

test('tomorrow uses the ZIP calendar across fall-back and includes its overnight period', async () => {
  const periods = ['2026-11-02T09:00:00Z', '2026-11-02T13:00:00Z', '2026-11-03T01:00:00Z', '2026-11-03T14:00:00Z']
    .map((startTime, i) => ({ ...period, name: String(i), startTime, detailedForecast: 'Detailed outlook' }));
  const getDay = day => getForecast('02108', responses(address, point, { properties: { periods } }), { day },
    () => Date.parse('2026-11-01T04:30:00Z'));
  const report = await getDay('tomorrow');
  assert.equal(report.date, '2026-11-02');
  assert.deepEqual(report.periods.map(p => p.name), ['0', '1', '2']);
  assert.deepEqual(report, await getDay('2026-11-02'));
  assert.match(formatForecast(report, Infinity, true), /Detailed outlook/);
  await assert.rejects(getDay('today'), /2026-11-01/);
});

test('next precip searches upcoming contiguous hourly periods including exact threshold and zero', async () => {
  const hour = n => `2026-12-01T${String(n).padStart(2, '0')}:00:00Z`;
  const periods = [[8, 99], [9, null], [10, 0], [11, 40], [12, 65], [14, 80]].map(([h, value]) => ({
    ...period, startTime: hour(h), endTime: hour(h + 1), probabilityOfPrecipitation: { value }, shortForecast: h === 12 ? 'Snow' : 'Rain'
  }));
  const get = nextPrecip => getForecast('02108', responses(address, point, { properties: { periods } }), { nextPrecip }, () => Date.parse(hour(9)));
  const result = await get(40);
  assert.deepEqual(result.window, { startTime: hour(11), endTime: hour(13), peakPercent: 65, summaries: ['Rain', 'Snow'] });
  assert.equal((await get(0)).window.startTime, hour(10));
  const none = await get(95);
  assert.equal(none.window, null);
  assert.equal(none.unavailablePeriods, 2);
  assert.equal(none.missingHours, 1);
  assert.match(formatForecast(none), /95% through Dec 1, 10:00 AM EST/);
});

test('next precip reports four missing forecast hours across a daylight-saving offset change', async () => {
  const periods = [
    { startTime: '2026-11-01T00:00:00-04:00', endTime: '2026-11-01T01:00:00-04:00' },
    { startTime: '2026-11-01T04:00:00-05:00', endTime: '2026-11-01T05:00:00-05:00' }
  ].map(times => ({ ...period, ...times, probabilityOfPrecipitation: { value: 0 } }));
  const report = await getForecast('02108', responses(address, point, { properties: { periods } }),
    { nextPrecip: 40 }, () => Date.parse(periods[0].startTime));
  assert.equal(report.window, null);
  assert.equal(report.unavailablePeriods, 4);
  assert.equal(report.missingHours, 4);
  assert.match(formatForecast(report), /Hours absent from the forecast: 4/);
});

test('detailed alerts include official instructions, area and local times only when present', async () => {
  const fields = { headline: 'Flood Watch', areaDesc: 'Example County', effective: '2026-12-01T12:00:00Z',
    instruction: 'Monitor later forecasts.', expires: '2026-12-02T01:00:00Z' };
  const report = await getForecast('02108', responses(address, point, { features: [{ properties: fields }] }), { alerts: true, detail: true });
  assert.equal(report.alerts[0].instruction, fields.instruction);
  const output = formatForecast(report, Infinity, true);
  assert.match(output, /Example County\nEffective Dec 1, 7:00 AM EST/);
  assert.match(output, /Instructions: Monitor later forecasts\./);
  assert.doesNotMatch(output, /Onset|Ends /);
});

test('metric requests NWS SI forecast text, preserves wind ranges and displays Celsius dew point', async () => {
  const hour = { ...period, temperature: 5, temperatureUnit: 'C', windSpeed: '11 to 19 km/h',
    startTime: '2026-12-01T11:00:00Z', endTime: '2026-12-01T12:00:00Z', dewpoint: { unitCode: 'wmoUnit:degC', value: 0 } };
  const next = responses(address, point, { properties: { periods: [hour] } });
  const calls = [];
  const report = await getForecast('02108', url => { calls.push(url); return next(); }, { hourly: true, metric: true }, () => Date.parse(hour.startTime));
  assert.equal(calls.at(-1), point.properties.forecastHourly + '?units=si');
  const [reading] = report.periods;
  assert.equal(reading.windMinKmh, 11);
  assert.equal(reading.windMaxKmh, 19);
  assert.equal('windMinMph' in reading, false);
  assert.match(formatForecast(report, Infinity, false, true), /5°C · Wind NW 11 to 19 km\/h.*Dew point 0°C/);
});

test('only successful empty alerts mean no active alerts', async () => {
  const getAlerts = payload => getForecast('02108', responses(address, point, payload), { alerts: true });
  const empty = await getAlerts({ features: [] });
  assert.deepEqual(empty.alerts, []);
  assert.match(formatForecast(empty), /No active alerts/);
  await assert.rejects(getAlerts({}), /invalid alerts/);
  await assert.rejects(getAlerts(new Response(null, { status: 503 })), /HTTP 503/);
});

for (const [name, items, message] of [
  ['unknown ZIP', [new Response(null, { status: 404 })], /02108 was not found/],
  ['bad coordinates', [{ places: [{ latitude: '', longitude: 0 }] }], /coordinates/],
  ['outside coverage', [address, new Response(null, { status: 404 })], /No National Weather Service forecast/],
  ['rate limit', [address, point, new Response(null, { status: 429 })], /rate limit/],
  ['bad JSON', [new Response('<html>')], /invalid JSON/],
  ['unexpected forecast URL', [address, { properties: { forecast: 'https://example.com' } }], /invalid forecast URL/],
  ['empty forecast', [address, point, { properties: { periods: [] } }], /No National Weather Service forecast/],
  ['invalid period', [address, point, { properties: { periods: [null] } }], /invalid forecast period/]
]) {
  test(name, () => assert.rejects(getForecast('02108', responses(...items)), message));
}

test('CLI help and invalid arguments use the correct streams and exit codes', () => {
  const bin = fileURLToPath(new URL('../bin/zipwx.js', import.meta.url));
  for (const args of [[], ['2108'], ['02108', '90210'], ['--hourly'], ['02108', '--unknown'],
    ['02108', '--hours', '0'], ['02108', '--hours', '1.5'], ['02108', '--hours'],
    ['02108', '--now', '--alerts'], ['02108', '--now', '--hours', '2'], ['02108', '--day', '2026-02-30'],
    ['02108', '--next-precip', '101'], ['02108', '--next-precip', '0', '--now'], ['--help']]) {
    const help = args[0] === '--help';
    const result = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...process.env, ZIPWX_ZIP: '' } });
    assert.equal(result.status, help ? 0 : 2);
    assert.match(help ? result.stdout : result.stderr, /Usage: zipwx/);
    assert.equal(help ? result.stderr : result.stdout, '');
  }
});
