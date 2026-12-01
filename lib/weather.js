import { stripVTControlCharacters } from 'node:util';
import { localDates, nextPrecipitation, selectDay } from './outlook.js';
import { heatingDegreeDays, formatHdd } from './hdd.js';
import { compareYear, formatYear } from './yoy.js';

const nws = 'https://api.weather.gov';
const headers = { 'User-Agent': 'zipwx (npmjs.com/package/zipwx)' };
const observationMaxAge = 2 * 60 * 60 * 1000;

function zipRegion(zip) {
  if (/^00[679]/.test(zip)) return 'pr';
  if (/^008/.test(zip)) return 'vi';
  if (zip === '96799') return 'as';
  if (/^969[123]/.test(zip)) return 'gu';
  if (/^9695[012]$/.test(zip)) return 'mp';
  return 'us';
}

async function readJson(fetcher, url, service, missing) {
  const signal = AbortSignal.timeout(10_000);
  let response;
  try {
    response = await fetcher(url, { headers, signal, redirect: 'error' });
    if (response.ok) return await response.json();
  } catch (error) {
    if (signal.aborted) throw new Error(`${service} timed out. Try again.`);
    if (error instanceof SyntaxError) throw new Error(`${service} returned invalid JSON.`);
    throw new Error(`Could not read from ${service}. Check your connection and try again.`);
  }
  await response.body?.cancel();
  if (response.status === 404) throw Object.assign(new Error(missing), { status: 404 });
  const message = response.status === 429 ? `${service} rate limit reached. Try again later.` :
    `${service} returned HTTP ${response.status}. Try again later.`;
  throw Object.assign(new Error(message), { status: response.status });
}

function coordinate(value, limit) {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return;
  const number = Number(value);
  if (Number.isFinite(number) && Math.abs(number) <= limit) return number.toFixed(4);
}

function label(value) {
  if (typeof value !== 'string') return '';
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function percentage(quantity) {
  const value = quantity?.value;
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;
}

function temperatureReading(quantity, temperatureUnit) {
  if (!Number.isFinite(quantity?.value)) return null;
  const source = { 'wmoUnit:degC': 'C', 'wmoUnit:degF': 'F' }[quantity.unitCode];
  if (source !== 'C' && source !== 'F') return null;
  let value = quantity.value;
  if (temperatureUnit === 'F' && source === 'C') value = value * 9 / 5 + 32;
  if (temperatureUnit === 'C' && source === 'F') value = (value - 32) * 5 / 9;
  const unit = ['C', 'F'].includes(temperatureUnit) ? temperatureUnit : source;
  return { value, unit };
}

function degrees(reading) {
  return reading ? `${Math.round(reading.value)}°${reading.unit}` : '—';
}

function timestamp(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value)) ? value : null;
}

function localClock(timeZone, includeDate) {
  let formatter;
  if (typeof timeZone === 'string' && timeZone) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
        ...(includeDate && { month: 'short', day: 'numeric' })
      });
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return timestamp => {
    // Require an explicit offset so the host's time zone cannot affect the report.
    if (typeof timestamp !== 'string' || !/(Z|[+-]\d\d:\d\d)$/i.test(timestamp)) return '—';
    const instant = Date.parse(timestamp);
    return formatter && Number.isFinite(instant) ? formatter.format(instant) : '—';
  };
}

function nwsLink(value, kind) {
  if (typeof value !== 'string' || !value.startsWith(nws + '/') || new URL(value).origin !== nws) {
    throw new Error(`NWS returned an invalid ${kind} URL.`);
  }
  return value;
}

async function currentObservation(stationsUrl, fetcher, metric, now) {
  const missing = 'No nearby station observation is available.';
  if (!stationsUrl) throw new Error(missing);
  const stations = await readJson(fetcher, nwsLink(stationsUrl, 'stations'), 'NWS stations', missing);
  if (!Array.isArray(stations?.features)) throw new Error('NWS returned an invalid station list.');
  let newest;
  for (const station of stations.features.slice(0, 3)) {
    const id = station?.properties?.stationIdentifier;
    if (typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id)) continue;
    let observation;
    try {
      observation = (await readJson(fetcher, `${nws}/stations/${id}/observations/latest`, 'NWS observation', missing))?.properties;
    } catch (error) {
      if (error.status === 429) throw error;
      if (error.status === 404 || error.status === 410) continue;
      if (newest) continue;
      throw error;
    }
    const observedAt = timestamp(observation?.timestamp);
    if (!observedAt || Date.parse(observedAt) > now) continue;
    const temperature = temperatureReading(observation.temperature, metric ? 'C' : 'F');
    const conditions = label(observation.textDescription) || null;
    const speed = observation.windSpeed;
    const windKmh = speed?.unitCode === 'wmoUnit:km_h-1' && Number.isFinite(speed.value) ? speed.value : null;
    if (!conditions && !temperature && windKmh === null) continue;
    const stale = now - Date.parse(observedAt) > observationMaxAge;
    const reading = { stationId: id, stationName: label(station.properties.name) || id, observedAt, stale,
      conditions, temperature, ...(metric ? { windKmh } : { windMph: windKmh === null ? null : windKmh / 1.609344 }),
      windDirectionDegrees: Number.isFinite(observation.windDirection?.value) ? observation.windDirection.value : null };
    if (!stale) return reading;
    if (!newest || Date.parse(observedAt) > Date.parse(newest.observedAt)) newest = reading;
  }
  if (newest) return newest;
  throw new Error(missing);
}

async function activeAlerts(lat, lon, fetcher, detail) {
  const alerts = [];
  const visited = new Set();
  let url = `${nws}/alerts?active=true&point=${lat},${lon}`;
  while (url) {
    if (visited.has(url)) throw new Error('NWS returned a repeated alerts page.');
    visited.add(url);
    const page = await readJson(fetcher, nwsLink(url, 'alerts'), 'NWS alerts', 'Active alerts could not be retrieved.');
    if (!Array.isArray(page?.features)) throw new Error('NWS returned an invalid alerts response.');
    for (const feature of page.features) {
      const alert = feature?.properties;
      const headline = label(alert?.headline) || label(alert?.event);
      if (!headline) throw new Error('NWS returned an invalid alert.');
      alerts.push({ headline, event: label(alert.event) || null, severity: label(alert.severity) || null, expires: timestamp(alert.expires),
        ...(detail && { area: label(alert.areaDesc) || null, effective: timestamp(alert.effective), onset: timestamp(alert.onset),
          ends: timestamp(alert.ends), instruction: label(alert.instruction) || null, description: label(alert.description) || null }) });
    }
    url = page.pagination?.next;
  }
  return alerts;
}

function dailyForecast(periods, timeZone) {
  const localDate = localDates(timeZone);
  const days = new Map();
  for (const period of periods) {
    if (!period.startTime || typeof period.isDaytime !== 'boolean') throw new Error('NWS returned an invalid daily forecast period.');
    const date = localDate.format(Date.parse(period.startTime));
    const day = days.get(date) ?? { date, high: null, low: null, peakPrecipitationPercent: null, outlooks: [] };
    const field = period.isDaytime ? 'high' : 'low';
    const reading = period.temperature;
    if (reading && (!day[field] || (period.isDaytime ? reading.value > day.high.value : reading.value < day.low.value))) day[field] = reading;
    if (period.precipitationPercent !== null) day.peakPrecipitationPercent = Math.max(day.peakPrecipitationPercent ?? 0, period.precipitationPercent);
    if (period.summary && !day.outlooks.includes(period.summary)) day.outlooks.push(period.summary);
    days.set(date, day);
  }
  return Array.from(days.values(), ({ outlooks, ...day }) => ({ ...day, summary: outlooks.join(' / ') || null }));
}

export async function getForecast(zip, fetcher = fetch, { hours, hourly = false, now = false, alerts = false, daily = false, metric = false,
  detail = false, day, nextPrecip, hdd = false, yoy = false } = {}, clock = Date.now) {
  let region = zipRegion(zip);
  const lookup = code => readJson(fetcher, `https://api.zippopotam.us/${code}/${zip}`, 'ZIP lookup', `ZIP code ${zip} was not found.`);
  let address;
  try {
    address = await lookup(region);
  } catch (error) {
    if (region === 'us' || error.status !== 404) throw error;
    region = 'us';
    address = await lookup(region);
  }
  const place = address?.places?.[0];
  const lat = coordinate(place?.latitude, 90);
  const lon = coordinate(place?.longitude, 180);
  if (!lat || !lon) throw new Error(`ZIP lookup returned no usable coordinates for ${zip}.`);

  const unavailable = `No National Weather Service forecast is available for ${zip}.`;
  const point = await readJson(fetcher, `${nws}/points/${lat},${lon}`, 'NWS point lookup', unavailable);
  const properties = point?.properties;
  const city = label(place['place name']) || null;
  const state = region === 'us' ? label(place['state abbreviation']) || null : region.toUpperCase();
  const location = { zip, city, state, timeZone: label(properties?.timeZone) || null };
  if (now) return { mode: 'now', location, observation: await currentObservation(properties?.observationStations, fetcher, metric, clock()) };
  if (alerts) return { mode: 'alerts', location, alerts: await activeAlerts(lat, lon, fetcher, detail) };
  hourly ||= hours !== undefined || nextPrecip !== undefined || hdd || yoy;
  const url = hourly ? properties?.forecastHourly : properties?.forecast;
  if (!url) throw new Error(unavailable);
  const endpoint = new URL(nwsLink(url, 'forecast'));
  // Use one hourly source for HDD so rounding by the provider cannot change the metric equivalent.
  if (metric && !hdd && !yoy) endpoint.searchParams.set('units', 'si');
  const forecast = await readJson(fetcher, endpoint.href, 'NWS forecast', unavailable);
  const periods = forecast?.properties?.periods;
  if (!Array.isArray(periods) || periods.length === 0) throw new Error(unavailable);
  const selected = periods.map(period => {
    const name = label(period?.name) || null;
    const startTime = timestamp(period?.startTime);
    if (hourly ? !startTime : !name) throw new Error('NWS returned an invalid forecast period.');
    const unit = label(period.temperatureUnit);
    const windSpeed = label(period.windSpeed) || null;
    const range = /^(\d+(?:\.\d+)?)(?: to (\d+(?:\.\d+)?))? (mph|km\/h)$/i.exec(windSpeed);
    const expected = metric ? 'km/h' : 'mph';
    const min = range?.[3].toLowerCase() === expected ? Number(range[1]) : null;
    const max = min === null ? null : Number(range[2] ?? range[1]);
    return { name, startTime, endTime: timestamp(period.endTime),
      temperature: Number.isFinite(period.temperature) && unit ? { value: period.temperature, unit } : null,
      windDirection: label(period.windDirection) || null, windSpeed,
      ...(metric ? { windMinKmh: min, windMaxKmh: max } : { windMinMph: min, windMaxMph: max }),
      ...(daily && { isDaytime: period.isDaytime }),
      precipitationPercent: percentage(period.probabilityOfPrecipitation),
      ...(hourly && { humidityPercent: percentage(period.relativeHumidity), dewPoint: temperatureReading(period.dewpoint, unit) }),
      summary: label(period.shortForecast) || null, detail: label(period.detailedForecast) || null };
  });
  const instant = clock();
  const selectedDay = day && selectDay(selected, day, location.timeZone, instant);
  let dates;
  try {
    if (location.timeZone) dates = localDates(location.timeZone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  const solarDate = selectedDay?.date ?? dates?.format(instant);
  function solarTime(value) {
    return dates && timestamp(value) && dates.format(Date.parse(value)) === solarDate ? value : null;
  }
  const sun = properties.astronomicalData;
  const metadata = { location, sunrise: solarTime(sun?.sunrise), sunset: solarTime(sun?.sunset), updatedAt: timestamp(forecast.properties.updateTime) };
  if (hdd || yoy) {
    const outlook = heatingDegreeDays(selected, location.timeZone, metric);
    if (yoy) {
      const comparison = await compareYear(outlook, lat, lon, url => readJson(fetcher, url, 'NOAA historical lookup', 'Historical data could not be retrieved.'));
      return { mode: hdd ? 'hdd' : 'daily', yoy: true, ...metadata, ...comparison };
    }
    return { mode: 'hdd', ...metadata, ...outlook };
  }
  if (daily) return { mode: 'daily', ...metadata, days: dailyForecast(selected, location.timeZone) };
  if (selectedDay) return { mode: 'day', ...metadata, ...selectedDay };
  if (nextPrecip !== undefined) return { mode: 'next-precip', ...metadata, ...nextPrecipitation(selected, nextPrecip, instant) };
  if (hourly) {
    const upcoming = selected.filter(p => Date.parse(p.endTime) > instant).slice(0, hours);
    if (!upcoming.length) throw new Error('No upcoming hourly forecast is available.');
    return { mode: 'hourly', ...metadata, periods: upcoming };
  }
  return { mode: 'forecast', ...metadata, periods: selected };
}

export function formatForecast(report, columns = Infinity, detail = false, oneline = false) {
  const { location } = report;
  const cityState = [location.city, location.state].filter(Boolean).join(', ');
  const title = [cityState, location.zip].filter(Boolean).join(' ');
  if (report.yoy) return formatYear(report, title, oneline);
  if (report.mode === 'hdd') return formatHdd(report, title, oneline);
  const datedClock = localClock(location.timeZone, true);
  if (report.mode === 'next-precip') {
    const w = report.window;
    const lines = w
      ? [`${datedClock(w.startTime)} – ${datedClock(w.endTime)}`, `Peak precip ${w.peakPercent}%`, ...w.summaries]
      : [`No reported chance at or above ${report.threshold}% through ${datedClock(report.checkedThrough)}.`];
    if (report.unavailablePeriods) lines.push(`Missing precipitation chances in ${report.unavailablePeriods} hourly period(s).`);
    if (report.missingHours) lines.push(`Hours absent from the forecast: ${report.missingHours}.`);
    return [title, ...lines].join(oneline ? ' · ' : '\n');
  }
  if (report.mode === 'alerts') {
    if (oneline) return [title, ...report.alerts.map(a => a.headline)].concat(report.alerts.length ? [] : ['No active alerts.']).join(' · ');
    const lines = report.alerts.map(a => {
      const fields = [a.headline];
      if (detail && a.area) fields.push(`Area: ${a.area}`);
      if (detail && a.effective) fields.push(`Effective ${datedClock(a.effective)}`);
      if (detail && a.onset) fields.push(`Onset ${datedClock(a.onset)}`);
      if (detail && a.ends) fields.push(`Ends ${datedClock(a.ends)}`);
      fields.push(`Expires ${datedClock(a.expires)}`);
      if (detail && a.description) fields.push(a.description);
      if (detail && a.instruction) fields.push(`Instructions: ${a.instruction}`);
      return fields.join('\n');
    });
    return [title, ...(lines.length ? lines : ['No active alerts.'])].join('\n\n');
  }
  if (report.mode === 'now') {
    const obs = report.observation;
    const metric = 'windKmh' in obs;
    const speed = metric ? obs.windKmh : obs.windMph;
    const wind = speed === null ? '—' : `${Math.round(speed)} ${metric ? 'km/h' : 'mph'}`;
    const direction = obs.windDirectionDegrees === null ? '' : ` from ${Math.round(obs.windDirectionDegrees)}°`;
    const time = datedClock(obs.observedAt) + (obs.stale ? ' (stale)' : '');
    if (oneline) return [title, degrees(obs.temperature), obs.conditions || '—', `Wind ${wind}${direction}`, `${obs.stationId} ${time}`].join(' · ');
    return `${title}\n${obs.stationName} (${obs.stationId})\nObserved ${time}\n\n${obs.conditions || '—'}  ${degrees(obs.temperature)}  Wind ${wind}${direction}`;
  }
  const hourly = report.mode === 'hourly';
  const daily = report.mode === 'daily';
  const headings = daily ? ['Date', 'High', 'Low', 'Peak precip'] : [hourly ? 'Hour' : 'Period', 'Temp', 'Wind', 'Precip'];
  if (hourly) headings.push('Humidity', 'Dew point');
  headings.push('Summary');
  const percent = value => value === null ? '—' : `${Math.round(value)}%`;
  const entries = daily ? report.days : report.periods;
  const visible = oneline ? entries.slice(0, 1) : entries;
  const rows = daily ? visible.map(d => [d.date, degrees(d.high), degrees(d.low), percent(d.peakPrecipitationPercent), d.summary || '—']) : visible.map(p => {
    const wind = [p.windDirection, p.windSpeed].filter(Boolean).join(' ');
    const row = [hourly ? datedClock(p.startTime) : p.name, degrees(p.temperature), wind || '—', percent(p.precipitationPercent)];
    if (hourly) row.push(percent(p.humidityPercent), degrees(p.dewPoint));
    return [...row, (detail && p.detail) || p.summary || '—'];
  });
  if (oneline) {
    const first = rows[0];
    const readings = first.slice(1, -1).map((cell, i) => `${headings[i + 1]} ${cell}`);
    return [title, first[0], ...readings, first.at(-1)].join(' · ');
  }
  const clock = localClock(location.timeZone, false);
  const solar = report.sunrise || report.sunset ? `Sunrise ${clock(report.sunrise)}  Sunset ${clock(report.sunset)}\n` : '';
  const metadata = `${solar}Updated ${datedClock(report.updatedAt)}`;
  const header = title + '\n' + metadata;
  const table = [headings, ...rows];
  const widths = table[0].map((_, i) => Math.max(...table.map(row => row[i].length)));
  if (detail || widths.reduce((sum, width) => sum + width, 2 * (headings.length - 1)) > columns) {
    return [header, ...rows.map(row => {
      const readings = row.slice(1, -1).map((cell, i) => `${headings[i + 1]} ${cell}`);
      return [row[0], readings.join('  '), row.at(-1)].join('\n');
    })].join('\n\n');
  }
  return header + '\n\n' + table.map(row => row.map((cell, i) =>
    i === row.length - 1 ? cell : cell.padEnd(widths[i])).join('  ')).join('\n');
}
