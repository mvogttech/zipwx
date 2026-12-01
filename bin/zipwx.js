#!/usr/bin/env node
import { getForecast, formatForecast } from '../lib/weather.js';
import { parseArgs } from 'node:util';
import { cachedFetch } from '../lib/cache.js';

const usage = [
  'Usage: zipwx [ZIP] [--daily | --day DAY | --hourly | --hours N | --hdd | --next-precip PCT | --now | --alerts] [options]',
  '  ZIP        Five-digit US ZIP code (defaults to ZIPWX_ZIP).',
  '  --daily    Group forecast highs, lows and peak precip by local date.',
  '  --hdd      Forecast heating degree days, base 65°F. Total includes complete local dates.',
  '  --yoy      Compare --daily or --hdd with last year’s observed temperatures.',
  '  --day DAY  Show periods for today, tomorrow, or YYYY-MM-DD.',
  '  --next-precip PCT  Find the first hourly stretch at or above PCT (0–100).',
  '  --refresh  Bypass the local cache and update it with fresh results.',
  '  --metric   Use Celsius and km/h.',
  '  --oneline  Print a compact status line.',
  '  --detail   Show full forecast text or official alert details.',
  '  --hourly  Show hourly forecasts with humidity and dew point.',
  '  --hours N  Show the first N available hourly periods.',
  '  --now      Show the latest observation from a nearby station.',
  '  --alerts   Show active NWS alerts covering the forecast point.',
  '  --json     Write machine-readable JSON.',
  'Example: zipwx 02108 --hours 6'
].join('\n');
const args = process.argv.slice(2);

function parseCommand() {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    hourly: { type: 'boolean' }, hours: { type: 'string' }, detail: { type: 'boolean' },
    now: { type: 'boolean' }, alerts: { type: 'boolean' }, json: { type: 'boolean' },
    daily: { type: 'boolean' }, metric: { type: 'boolean' }, oneline: { type: 'boolean' },
    day: { type: 'string' }, 'next-precip': { type: 'string' }, refresh: { type: 'boolean' }, hdd: { type: 'boolean' }, yoy: { type: 'boolean' }
  } });
  const zip = positionals[0] ?? process.env.ZIPWX_ZIP;
  if (positionals.length > 1 || !/^\d{5}$/.test(zip)) throw new Error('Enter one five-digit US ZIP code or set ZIPWX_ZIP.');
  if (values.hours !== undefined) {
    if (!/^[1-9]\d*$/.test(values.hours) || !Number.isSafeInteger(Number(values.hours))) {
      throw new Error('--hours requires a positive whole number.');
    }
    values.hours = Number(values.hours);
  }
  if (values.day !== undefined && !['today', 'tomorrow'].includes(values.day)) {
    const iso = new Date(values.day + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.day) || !Number.isFinite(+iso) || !iso.toISOString().startsWith(values.day))
      throw new Error('--day requires today, tomorrow, or a valid YYYY-MM-DD date.');
  }
  const threshold = values['next-precip'];
  if (threshold !== undefined) {
    if (!/^\d{1,3}$/.test(threshold) || Number(threshold) > 100) throw new Error('--next-precip requires a whole percentage from 0 to 100.');
    values.nextPrecip = Number(threshold);
  }
  if ([values.now, values.alerts, values.daily, values.day, values.hdd, threshold !== undefined, values.hourly || values.hours].filter(Boolean).length > 1)
    throw new Error('Choose one forecast, observation, or alerts mode.');
  if ((values.now || threshold !== undefined || values.daily || values.oneline || values.hdd) && values.detail)
    throw new Error('--detail requires a full-length day/night, hourly, or alerts report.');
  if (values.json && values.oneline) throw new Error('Choose --json or --oneline.');
  if (values.yoy && !values.daily && !values.hdd) throw new Error('--yoy requires --hdd or --daily.');
  return { zip, options: values };
}

process.stdout.on('error', error => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(usage);
} else {
  let command;
  try {
    command = parseCommand();
    const { zip, options } = command;
    const report = await getForecast(zip, cachedFetch({ jsonOnly: true, refresh: options.refresh }), options);
    console.log(options.json ? JSON.stringify(report, null, 2) : formatForecast(report, process.stdout.columns, options.detail, options.oneline));
  } catch (error) {
    console.error(`zipwx: ${error.message}`);
    if (!command) console.error(usage);
    process.exitCode = command ? 1 : 2;
  }
}
