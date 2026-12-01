import { stripVTControlCharacters } from 'node:util';

const api = 'https://www.ncei.noaa.gov/access/services/';

function previousDate(date) {
  if (date.endsWith('-02-29')) return null;
  return (Number(date.slice(0, 4)) - 1) + date.slice(4);
}

function distanceKm(lat, lon, stationLat, stationLon) {
  const rad = Math.PI / 180;
  const a = Math.sin((stationLat - lat) * rad / 2) ** 2
    + Math.cos(lat * rad) * Math.cos(stationLat * rad) * Math.sin((stationLon - lon) * rad / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, a)));
}

async function observations(lat, lon, dates, completeDates, read) {
  const params = { dataset: 'daily-summaries', dataTypes: 'TMAX,TMIN', startDate: dates[0], endDate: dates.at(-1) };
  const latitudeSpan = 80 / 111;
  const longitudeSpan = latitudeSpan / Math.cos(lat * Math.PI / 180);
  const bbox = [Math.min(90, lat + latitudeSpan), Math.max(-180, lon - longitudeSpan),
    Math.max(-90, lat - latitudeSpan), Math.min(180, lon + longitudeSpan)].map(v => v.toFixed(4)).join(',');
  const search = await read(api + 'search/v1/data?' + new URLSearchParams({ ...params, bbox, limit: '100' }));
  if (!Array.isArray(search?.results)) throw new Error('NOAA returned an invalid historical station search.');
  const candidates = [];
  for (const result of search.results) {
    const station = result?.stations?.[0];
    const [x, y] = Array.isArray(result?.centroid) ? result.centroid : [];
    if (!/^[A-Z0-9]{11}$/.test(station?.id) || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const distance = distanceKm(lat, lon, y, x);
    if (distance > 80) continue;
    const name = stripVTControlCharacters(String(station.name || station.id)).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    candidates.push({ id: station.id, name, distanceKm: distance });
  }
  const nearby = candidates.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, 8);
  if (!nearby.length) return null;
  const rows = await read(api + 'data/v1?' + new URLSearchParams({ ...params, stations: nearby.map(s => s.id).join(','),
    units: 'standard', includeAttributes: 'true', format: 'json' }));
  if (!Array.isArray(rows)) throw new Error('NOAA returned invalid daily observations.');
  let best;
  for (const station of nearby) {
    const records = new Map();
    for (const row of rows) {
      if (row?.STATION !== station.id || !dates.includes(row.DATE)) continue;
      const valid = ['TMAX', 'TMIN'].every(k => /^-?\d+(\.\d+)?$/.test(row[k]) && !row[k + '_ATTRIBUTES']?.split(',')[1]?.trim());
      if (valid && Number(row.TMAX) >= Number(row.TMIN)) records.set(row.DATE, { high: Number(row.TMAX), low: Number(row.TMIN) });
    }
    const matches = [...records.keys()].filter(d => completeDates.has(d)).length;
    if (records.size && (!best || matches > best.matches)) best = { station, records, matches };
  }
  return best;
}

export async function compareYear(outlook, lat, lon, read) {
  const dates = outlook.days.map(d => previousDate(d.date)).filter(Boolean);
  const completeDates = new Set(outlook.days.filter(d => d.complete).map(d => previousDate(d.date)));
  const source = dates.length ? await observations(Number(lat), Number(lon), dates, completeDates, read) : null;
  const metric = outlook.temperatureUnit === 'C';
  const temperature = f => metric ? (f - 32) * 5 / 9 : f;
  let forecastSum = 0;
  let observedSum = 0;
  let matchedDays = 0;
  const days = outlook.days.map(day => {
    const historicalDate = previousDate(day.date);
    const record = source?.records.get(historicalDate);
    let observed = null;
    let change = null;
    if (record) {
      const high = temperature(record.high);
      const low = temperature(record.low);
      const hddF = Math.max(0, 65 - (record.high + record.low) / 2);
      const hdd = metric ? hddF * 5 / 9 : hddF;
      observed = { high, low, hdd };
      if (day.complete) {
        matchedDays++;
        forecastSum += day.hdd;
        observedSum += hdd;
        change = { high: day.high - high, low: day.low - low, hdd: day.hdd - hdd };
      }
    }
    return { ...day, historicalDate, observed, change };
  });
  return { days, temperatureUnit: outlook.temperatureUnit, unit: outlook.unit, baseTemperature: outlook.baseTemperature,
    station: source?.station ?? null, source: 'NOAA GHCN-Daily', matchedDays,
    totals: { forecastHdd: matchedDays ? forecastSum : null, observedHdd: matchedDays ? observedSum : null,
      changeHdd: matchedDays ? forecastSum - observedSum : null, changePercent: observedSum ? (forecastSum - observedSum) / observedSum * 100 : null } };
}

export function formatYear(report, title, oneline) {
  const num = v => v == null ? '—' : v.toFixed(1);
  const delta = v => v > 0 ? '+' + num(v) : num(v);
  const t = report.totals;
  const total = report.matchedDays
    ? `HDD: forecast ${num(t.forecastHdd)}, last year ${num(t.observedHdd)}, change ${delta(t.changeHdd)} ${report.unit}` +
      (t.changePercent === null ? '' : ` (${delta(t.changePercent)}%)`)
    : 'No matched complete dates';
  const station = report.station;
  const source = station ? `${station.name} (${station.id}, ${num(station.distanceKm)} km)` : 'No usable station observations';
  const header = `${title} · Forecast vs last year observed`;
  const footer = `${total} · ${report.matchedDays} matched day${report.matchedDays === 1 ? '' : 's'}`;
  if (oneline) {
    const day = report.days.find(d => d.change);
    const summary = report.mode === 'daily' && day
      ? `${day.date} · high ${num(day.high)}°${report.temperatureUnit} (Δ ${delta(day.change.high)}°), low ${num(day.low)}°${report.temperatureUnit} (Δ ${delta(day.change.low)}°)` : footer;
    return [header, summary, source].join(' · ');
  }
  const hdd = report.mode === 'hdd';
  const headings = hdd ? ['Forecast', 'Observed', 'Δ HDD'] : ['High', 'Yr high', 'Δ high', 'Low', 'Yr low', 'Δ low'];
  const lines = report.days.map(d => {
    const values = hdd ? [num(d.hdd), num(d.observed?.hdd), delta(d.change?.hdd)] :
      [num(d.high), num(d.observed?.high), delta(d.change?.high), num(d.low), num(d.observed?.low), delta(d.change?.low)];
    return [d.date, (d.historicalDate ?? '—').padEnd(10), ...values.map(v => v.padStart(8)),
      d.complete ? '' : 'partial forecast'].join('  ').trimEnd();
  });
  return [header, `NOAA station: ${source}`, hdd ? `HDD in ${report.unit}` : `Calendar-day temperatures in °${report.temperatureUnit}`,
    '', ['Date      ', 'Prior date', ...headings.map(s => s.padStart(8))].join('  '), ...lines, '', footer].join('\n');
}
