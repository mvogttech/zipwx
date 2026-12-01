import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cachedFetch } from '../lib/cache.js';

test('NOAA historical endpoints reuse headerless results for one day and honor refresh and explicit headers', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zipwx-noaa-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const path of ['search/v1/data', 'data/v1']) {
    const url = 'https://www.ncei.noaa.gov/access/services/' + path + '?dataset=daily-summaries';
    let calls = 0;
    let now = Date.now();
    let headers = {};
    const fetcher = async () => Response.json(++calls, { headers });
    const read = async (refresh = false) => (await cachedFetch({ directory, clock: () => now, fetcher, refresh })(url)).json();
    assert.equal(await read(), 1);
    now += 86_399_999;
    assert.equal(await read(), 1);
    now++;
    assert.equal(await read(), 2);
    headers = { 'cache-control': 'max-age=10' };
    assert.equal(await read(true), 3);
    assert.equal(await read(), 3);
    now += 10_000;
    headers = { 'cache-control': 'no-store' };
    assert.equal(await read(), 4);
    assert.equal(await read(), 5);
  }
});

test('a delayed response in another process cannot undo a newer refresh', { timeout: 10000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zipwx-race-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const moduleUrl = new URL('../lib/cache.js', import.meta.url).href;
  const script = `
    import { cachedFetch } from ${JSON.stringify(moduleUrl)};
    const [directory, url] = process.argv.slice(1);
    const fetcher = async () => {
      await new Promise(resolve => { process.once('message', resolve); process.send('started'); });
      return Response.json('older', { headers: { 'cache-control': 'max-age=600' } });
    };
    await cachedFetch({ directory, fetcher })(url);
    process.disconnect();
  `;
  for (const status of [404, 200]) {
    const url = 'https://api.weather.gov/forecast/' + status;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, directory, url],
      { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => child.kill());
    const exited = once(child, 'exit');
    await once(child, 'message');
    const fetcher = async () => status === 404 ? new Response(null, { status }) :
      Response.json('newer', { headers: { 'cache-control': 'max-age=600' } });
    assert.equal((await cachedFetch({ directory, fetcher, refresh: true })(url)).status, status);
    child.send('release');
    assert.equal((await exited)[0], 0);
    const next = await cachedFetch({ directory, fetcher: async () => Response.json('network') })(url);
    assert.equal(await next.json(), status === 404 ? 'network' : 'newer');
  }
});

test('refresh invalidates a removed resource and preserves the previous entry on transient failure', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zipwx-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const failure of [404, 410, 503, 'timeout']) {
    let calls = 0;
    const url = 'https://api.weather.gov/forecast/' + failure;
    const fetcher = async () => {
      calls++;
      if (calls === 2) {
        if (failure === 'timeout') throw new Error('timeout');
        return new Response(null, { status: failure });
      }
      return Response.json(calls, { headers: { 'cache-control': 'max-age=600' } });
    };
    const read = refresh => cachedFetch({ directory, fetcher, refresh })(url);
    assert.equal(await (await read(false)).json(), 1);
    if (failure === 'timeout') await assert.rejects(read(true), /timeout/);
    else assert.equal((await read(true)).status, failure);
    assert.equal(await (await read(false)).json(), [404, 410].includes(failure) ? 3 : 1);
  }
});

test('disk cache survives fresh clients, respects upstream age, and recovers from corrupt entries', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zipwx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  let now = Date.now();
  const fetcher = async () => Response.json({ sequence: ++calls }, { headers: { 'cache-control': 'public, max-age=60', age: '50' } });
  const read = async (refresh = false) => (await (await cachedFetch({ fetcher, directory: dir, clock: () => now, refresh })('https://api.weather.gov/forecast')).json()).sequence;
  assert.equal(await read(), 1);
  now += 9_999;
  assert.equal(await read(), 1);
  now += 1;
  assert.equal(await read(), 2);
  const slot = join(dir, (await readdir(dir))[0]);
  await writeFile(join(slot, (await readdir(slot))[0], 'entry'), 'broken');
  assert.equal(await read(), 3);
  assert.equal(await read(true), 4);
  assert.equal(await read(), 4);
});

test('no-store, no-cache, expired data and errors never become fresh cache hits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'zipwx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [status, directive] of [[200, 'no-cache, max-age=60'], [200, 'no-store'], [200, 'max-age=0'], [503, 'max-age=60']]) {
    let calls = 0;
    const request = cachedFetch({ fetcher: async () => Response.json(++calls, { status, headers: { 'cache-control': directive } }), directory: dir });
    for (let i = 0; i < 2; i++) await request('https://api.zippopotam.us/us/02108');
    assert.equal(calls, 2);
  }
});

test('JSON-only refresh preserves cached data when the upstream body is malformed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'zipwx-json-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const url = 'https://api.zippopotam.us/us/02108';
  let calls = 0;
  const fetcher = async () => new Response(++calls === 1 ? 'false' : '{');
  const read = refresh => cachedFetch({ directory, fetcher, refresh, jsonOnly: true })(url);
  assert.equal(await (await read(false)).json(), false);
  await assert.rejects(read(true), SyntaxError);
  assert.equal(await (await read(false)).json(), false);
  const response = await cachedFetch({ directory, fetcher })(url);
  assert.equal(await response.text(), 'false');
  assert.equal(calls, 2);
});
