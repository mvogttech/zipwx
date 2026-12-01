import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const day = 86_400_000;
const historicalEndpoints = new Set([
  'https://www.ncei.noaa.gov/access/services/search/v1/data',
  'https://www.ncei.noaa.gov/access/services/data/v1'
]);

function cacheDirectory() {
  const base = process.platform === 'win32' && process.env.LOCALAPPDATA
    || process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(base, 'zipwx', 'v2');
}

function expiry(url, headers, now) {
  const control = headers.get('cache-control') || '';
  if (/\b(no-store|no-cache)\b/i.test(control) || headers.get('vary')?.includes('*')) return 0;
  const lifetime = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?:,|$)/i.exec(control);
  const date = Date.parse(headers.get('date'));
  const origin = Number.isFinite(date) ? date : now;
  const age = Math.max(0, now - origin, Number(headers.get('age')) * 1000);
  let ttl;
  if (lifetime) ttl = Number(lifetime[1]) * 1000;
  else if (headers.has('expires')) ttl = Date.parse(headers.get('expires')) - origin;
  else if (url.startsWith('https://api.zippopotam.us/') || historicalEndpoints.has(url.split('?')[0])) ttl = day;
  else return 0;
  return now + Math.min(day, ttl - age);
}

// The CLI consumes successful responses only through json().
function parsedResponse(data) {
  return { ok: true, status: 200, json: async () => data };
}

// Reserve a numbered directory before fetching. Only a newer successful request can
// retire it, so an older response cannot overwrite a newer response or invalidation.
async function reserve(slot, url, refresh, clock) {
  await mkdir(slot, { recursive: true, mode: 0o700 });
  for (;;) {
    const previous = (await readdir(slot)).filter(n => /^[1-9]\d*$/.test(n)).map(Number).sort((a, b) => b - a);
    if (!refresh) for (const n of previous) {
      try {
        const entry = JSON.parse(await readFile(join(slot, String(n), 'entry'), 'utf8'));
        if (entry.url === url && entry.expires > clock() && entry.data != null) return { hit: entry.data };
        break; // A committed miss or tombstone supersedes earlier entries.
      } catch (error) {
        if (error.code !== 'ENOENT') break;
      }
    }
    const directory = join(slot, String((previous[0] ?? 0) + 1));
    try {
      await mkdir(directory, { mode: 0o700 });
      return { directory, previous };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function discard(directory) {
  await rm(directory, { recursive: true, force: true }).catch(() => {});
}

export function cachedFetch({ fetcher = fetch, directory = cacheDirectory(), clock = Date.now, refresh = false, jsonOnly = false } = {}) {
  return async (url, options) => {
    const slot = join(directory, createHash('sha256').update(url).digest('hex').slice(0, 2));
    const reservation = await reserve(slot, url, refresh, clock).catch(() => null);
    if (!reservation) return fetcher(url, options);
    if ('hit' in reservation) return jsonOnly ? parsedResponse(reservation.hit) : Response.json(reservation.hit);
    let committed = false;
    try {
      const response = await fetcher(url, options);
      const removed = response.status === 404 || response.status === 410;
      if (response.status !== 200 && !removed) return response;
      const now = clock();
      let expires = removed ? 0 : expiry(url, response.headers, now);
      if (!(expires > now) && !refresh && !reservation.previous.length) return response;
      const cacheable = expires > now;
      let data;
      if (cacheable) {
        try {
          data = await (jsonOnly ? response : response.clone()).json();
        } catch (error) {
          if (jsonOnly) throw error;
          return response;
        }
      }
      try {
        // Hourly views select current periods at read time; day/night labels are relative to issuance.
        if (new URL(url).pathname.endsWith('/forecast')) {
          const end = Date.parse(data?.properties?.periods?.[0]?.endTime);
          if (Number.isFinite(end)) expires = Math.min(end, expires);
        }
        const temp = join(reservation.directory, 'pending');
        await writeFile(temp, JSON.stringify({ url, expires, data }), { mode: 0o600 });
        await rename(temp, join(reservation.directory, 'entry'));
        committed = true;
        for (const n of reservation.previous) await discard(join(slot, String(n)));
      } catch { /* An unwritable or superseded reservation leaves the network result usable. */ }
      return cacheable && jsonOnly ? parsedResponse(data) : response;
    } finally {
      if (!committed) await discard(reservation.directory);
    }
  };
}
