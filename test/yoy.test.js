import assert from 'node:assert/strict';
import test from 'node:test';
import { compareYear, formatYear } from '../lib/yoy.js';

const near = 'USW00000001';
const far = 'USW00000002';
const search = { results: [near, far].map((id, i) => ({
  stations: [{ id, name: id }], centroid: [-71 + 0.1 * i, 42]
})) };
const day = (date, complete = true) => ({ date, complete, high: complete ? 50 : null, low: complete ? 30 : null, hdd: complete ? 25 : null });
const outlook = { days: [day('2028-02-27', false), day('2028-02-28'), day('2028-02-29'), day('2028-03-01'), day('2028-03-02')],
  temperatureUnit: 'F', baseTemperature: 65, unit: '°F·days' };
const row = (id, date, high, low) => ({ STATION: id, DATE: '2027-' + date, TMAX: high, TMIN: low });

test('selects one station using matched coverage, excludes partial, leap and flagged dates', async () => {
  const records = [row(near, '02-28', '60', '40'), row(far, '02-27', '60', '40'),
    row(far, '02-28', '60', '40'), row(far, '03-01', '50', '20'),
    { ...row(far, '03-02', '50', '30'), TMIN_ATTRIBUTES: ',X,1' }];
  const urls = [];
  const result = await compareYear(outlook, 42, -71, async url => {
    urls.push(new URL(url));
    return urls.length === 1 ? search : records;
  });
  assert.equal(urls[0].searchParams.get('startDate'), '2027-02-27');
  assert.equal(urls[1].searchParams.get('stations'), near + ',' + far);
  assert.equal(result.station.id, far);
  assert.deepEqual(result.days.map(d => d.change?.hdd ?? null), [null, 10, null, -5, null]);
  assert.equal(result.days[2].historicalDate, null);
  assert.equal(result.days[0].observed.hdd, 15);
  assert.equal(result.matchedDays, 2);
  assert.equal(result.totals.forecastHdd, 50);
  assert.equal(result.totals.observedHdd, 45);
  assert.equal(result.totals.changePercent, 5 / 45 * 100);
});

test('metric observations, nearest tie-break, and zero historical baseline', async () => {
  const metric = { ...outlook, temperatureUnit: 'C', days: [{ date: '2028-03-01', complete: true, high: 10, low: 0, hdd: 13.3 }] };
  const result = await compareYear(metric, 42, -71, async url => url.includes('/search/') ? search :
    [row(near, '03-01', '86', '68'), row(far, '03-01', '68', '68')]);
  assert.equal(result.station.id, near);
  assert.deepEqual(result.days[0].observed, { high: 30, low: 20, hdd: 0 });
  assert.equal(result.days[0].change.high, -20);
  assert.equal(result.totals.changePercent, null);
  assert.match(formatYear({ ...result, mode: 'daily' }, 'Boston', true), /high 10.0°C/);
});

test('no observations produce null totals and a failed lookup propagates', async () => {
  const result = await compareYear(outlook, 42, -71, async () => ({ results: [] }));
  assert.equal(result.station, null);
  assert.equal(result.matchedDays, 0);
  assert.equal(result.totals.forecastHdd, null);
  await assert.rejects(compareYear(outlook, 42, -71, async () => { throw new Error('HTTP 503'); }), /503/);
});
