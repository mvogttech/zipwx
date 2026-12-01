import { localDates } from './outlook.js';

const hour = 3_600_000;

const baseF = 65;

function temperature(f, metric) {
  return metric ? (f - 32) * 5 / 9 : f;
}

export function dailyHeating(highF, lowF, metric) {
  const meanF = (highF + lowF) / 2;
  const hddF = Math.max(0, baseF - meanF);
  return { high: temperature(highF, metric), low: temperature(lowF, metric),
    mean: temperature(meanF, metric), hdd: metric ? hddF * 5 / 9 : hddF };
}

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
  const days = [];
  let completeDays = 0;
  let total = 0;
  for (const [date, hours] of groups) {
    const coveredHours = hours.filter(Number.isFinite).length;
    const complete = coveredHours === hours.length;
    const row = { date, complete, coveredHours, expectedHours: hours.length, high: null, low: null, mean: null, hdd: null };
    if (complete) {
      Object.assign(row, dailyHeating(Math.max(...hours), Math.min(...hours), metric));
      completeDays++;
      total += row.hdd;
    }
    days.push(row);
  }
  return { baseTemperature: temperature(baseF, metric), temperatureUnit: metric ? 'C' : 'F', unit: metric ? '°C·days' : '°F·days',
    days, completeDays, total: completeDays ? total : null };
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
