import { localDates } from './outlook.js';

const hour = 3_600_000;

export function heatingDegreeDays(periods, timeZone, metric) {
  const dates = localDates(timeZone);
  const readings = new Map();
  for (const period of periods) {
    const start = Date.parse(period.startTime);
    if (!Number.isFinite(start) || start % hour !== 0) throw new Error('Invalid hourly forecast start time.');
    const valid = Date.parse(period.endTime) - start === hour && period.temperature?.unit === 'F';
    readings.set(start, valid && !readings.has(start) ? period.temperature.value : null);
  }
  const first = Math.min(...readings.keys());
  const last = Math.max(...readings.keys());
  if (last - first > 31 * 24 * hour) throw new Error('Unexpected hourly forecast horizon.');
  const firstDate = dates.format(first);
  const lastDate = dates.format(last);
  let start = first;
  let end = last;
  while (dates.format(start - hour) === firstDate) start -= hour;
  while (dates.format(end + hour) === lastDate) end += hour;

  // Walk real elapsed hours. The ZIP-local date determines which hours belong together.
  const groups = new Map();
  for (let instant = start; instant <= end; instant += hour) {
    const date = dates.format(instant);
    if (!groups.has(date)) groups.set(date, []);
    groups.get(date).push(readings.get(instant));
  }
  const temperature = f => metric ? (f - 32) * 5 / 9 : f;
  const days = [];
  let completeDays = 0;
  let totalF = 0;
  for (const [date, hours] of groups) {
    const coveredHours = hours.filter(Number.isFinite).length;
    const complete = coveredHours === hours.length;
    const row = { date, complete, coveredHours, expectedHours: hours.length, high: null, low: null, mean: null, hdd: null };
    if (complete) {
      const high = Math.max(...hours);
      const low = Math.min(...hours);
      const mean = (high + low) / 2;
      const hdd = Math.max(0, 65 - mean);
      Object.assign(row, { high: temperature(high), low: temperature(low), mean: temperature(mean), hdd: metric ? hdd * 5 / 9 : hdd });
      completeDays++;
      totalF += hdd;
    }
    days.push(row);
  }
  return { baseTemperature: temperature(65), temperatureUnit: metric ? 'C' : 'F', unit: metric ? '°C·days' : '°F·days',
    days, completeDays, total: completeDays ? (metric ? totalF * 5 / 9 : totalF) : null };
}

export function formatHdd(report, title, oneline) {
  const number = value => value === null ? '—' : value.toFixed(1);
  const total = `Total ${number(report.total)} ${report.unit} across ${report.completeDays} complete day${report.completeDays === 1 ? '' : 's'}`;
  const header = `${title} · Forecast HDD (base ${number(report.baseTemperature)}°${report.temperatureUnit})`;
  if (oneline) return `${header} · ${total}`;
  const lines = report.days.map(d => [d.date, ...[d.high, d.low, d.mean, d.hdd].map(v => number(v).padStart(6)),
    `${d.coveredHours}/${d.expectedHours} hours${d.complete ? '' : ' (partial)'}`].join('  '));
  return [header, '', 'Date          High     Low    Mean     HDD  Coverage', ...lines, '', total].join('\n');
}
