export function localDates(timeZone) {
  if (!timeZone) throw new Error('NWS returned no forecast time zone.');
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

export function selectDay(periods, selector, timeZone, now) {
  const dates = localDates(timeZone);
  let date = selector;
  if (selector === 'today' || selector === 'tomorrow') {
    date = dates.format(now);
    if (selector === 'tomorrow') {
      // Advance the local calendar date, including across a DST transition.
      const calendar = new Date(date + 'T00:00:00Z');
      calendar.setUTCDate(calendar.getUTCDate() + 1);
      date = calendar.toISOString().slice(0, 10);
    }
  }
  const matches = periods.filter(p => p.startTime && dates.format(Date.parse(p.startTime)) === date);
  if (!matches.length) throw new Error(`No forecast periods are available for ${date}.`);
  return { date, periods: matches };
}

export function nextPrecipitation(periods, threshold, now) {
  const upcoming = periods.filter(p => Date.parse(p.endTime) > now);
  if (!upcoming.length) throw new Error('No upcoming hourly forecast is available.');
  let missingHours = 0;
  let lastEnd = now;
  for (const period of upcoming) {
    missingHours += Math.max(0, Math.ceil((Date.parse(period.startTime) - lastEnd) / 3_600_000));
    lastEnd = Math.max(lastEnd, Date.parse(period.endTime));
  }
  const horizon = { threshold, checkedThrough: upcoming.at(-1).endTime, missingHours,
    unavailablePeriods: missingHours + upcoming.filter(p => p.precipitationPercent === null).length };
  const start = upcoming.findIndex(p => p.precipitationPercent !== null && p.precipitationPercent >= threshold);
  if (start < 0) return { ...horizon, window: null };

  const first = upcoming[start];
  let endTime = first.endTime;
  let peakPercent = first.precipitationPercent;
  const summaries = new Set([first.summary]);
  for (const p of upcoming.slice(start + 1)) {
    if (Date.parse(p.startTime) !== Date.parse(endTime) || p.precipitationPercent === null || p.precipitationPercent < threshold) break;
    endTime = p.endTime;
    peakPercent = Math.max(peakPercent, p.precipitationPercent);
    summaries.add(p.summary);
  }
  return { ...horizon, window: { startTime: first.startTime, endTime, peakPercent, summaries: [...summaries].filter(Boolean) } };
}
