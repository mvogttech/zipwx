# zipwx

![zipwx](./assets/zipwx.jpg)

Get a US weather forecast in your terminal with Node.js 22 or newer. No API key, dependencies, or build step.

```sh
npx zipwx 02108
```

Pass one five-digit US ZIP code, or set `ZIPWX_ZIP` as your default. An explicit ZIP takes precedence. The report shows sunrise, sunset, and the forecast’s last update in the ZIP code’s local time. Each day and night period includes temperature, wind, precipitation chance, and a short outlook. A dash (—) means a value is unavailable.

```sh
npx zipwx 02108 --detail
npx zipwx 02108 --hourly
npx zipwx 02108 --hourly --detail
npx zipwx 02108 --hours 6
npx zipwx 02108 --hours 6 --json
npx zipwx 02108 --now
npx zipwx 02108 --alerts
npx zipwx 02108 --daily --metric
npx zipwx 02108 --now --oneline
npx zipwx 02108 --day tomorrow --detail
npx zipwx 02108 --next-precip 40
npx zipwx 02108 --alerts --detail
npx zipwx 02108 --refresh --now
npx zipwx 02108 --hdd
npx zipwx 02108 --hdd --metric --json
npx zipwx 02108 --hdd --yoy
npx zipwx 02108 --daily --yoy --metric --json
```

`--detail` prints the full forecast text for each period, using the short outlook when the longer text is unavailable. `--hourly` shows all available forecast hours in local time and adds humidity and dew point. Dew point uses the forecast temperature unit. On narrow terminals each period gets its own labeled block.

ZIP coordinates come from [Zippopotam.us](https://www.zippopotam.us/). The forecast covers the [National Weather Service](https://www.weather.gov/documentation/services-web-api) grid cell containing those coordinates. Coverage varies by location. Each network request has a ten-second timeout.

`--hours N` selects up to N hourly periods starting with the current hour, or the first available future hour. Hourly output skips periods that have already ended, including when reading a cached forecast. It works with `--detail` and `--oneline`.

`--day` accepts `today`, `tomorrow`, or a calendar date such as `2026-12-02`. It selects day and night periods starting on that date in the ZIP’s time zone. Use `--detail` for full outlooks or `--json` for the selected date and periods.

`--next-precip PCT` searches current and upcoming hourly forecasts for the first uninterrupted stretch at or above the given whole percentage (0–100). It shows the local start and end, peak chance, and NWS wording. Unknown probabilities and gaps break a stretch. If no hour qualifies, the report shows the end of the forecast horizon. In JSON, `unavailablePeriods` counts both absent hours and reported periods with unknown probabilities. `missingHours` counts just the absent hours. The report also includes `threshold`, `checkedThrough`, and a nullable `window`.

`--alerts --detail` adds the affected area, local timing, description, and official instructions when NWS supplies them. `--refresh` bypasses local cache reads for one invocation in any mode and stores fresh responses under the usual cache rules.

`--daily` groups periods by their start date in the ZIP’s time zone. Each row shows the daytime high, overnight low, highest precipitation chance among those periods, and their outlooks. A partial day can have a missing high or low. Daily JSON contains a `days` array.

`--hdd` estimates heating degree days from hourly forecast temperatures. For each complete ZIP-local date, it takes the highest and lowest hourly temperatures and computes `max(0, 65 − (high + low) / 2)` in Fahrenheit. For example, a high of 50°F and low of 30°F give 25 °F·days. Metric output uses the equivalent base of 18.33°C and reports 13.9 °C·days for that same forecast.

The HDD table shows valid hours against expected hours, including 23- and 25-hour daylight-saving days. Partial dates display a dash and contribute nothing to the total. JSON includes the base temperature, units, daily values and coverage, complete-day count, and total. When there are no complete dates, the total is `null`. A complete warm day contributes a numeric zero. Use `--oneline` for the total and its day count.

`--metric` requests metric forecast text and displays temperatures and dew points in °C and winds in km/h. Metric JSON uses `windMinKmh` and `windMaxKmh` for forecast wind ranges and `windKmh` for observations.

`--oneline` displays the first forecast period or day, the latest observation with its station and time, or active alert headlines. Use it for shell prompts and status bars. For example, set a default ZIP and display today's forecast:

```sh
export ZIPWX_ZIP=02108
npx zipwx --oneline
```

In PowerShell, set the default with `$env:ZIPWX_ZIP = '02108'`.

`--now` checks up to three nearby stations in distance order for a usable observation from the past two hours. If all usable observations are older, it shows the newest available reading with a stale label. JSON includes the boolean `observation.stale`.

Solar times appear only when their ZIP-local date matches the requested day (today by default). Missing or mismatched solar times are `null` in JSON.

`--alerts` lists active NWS alerts covering the ZIP coordinates and their local expiration times. An empty list means the lookup succeeded and returned no alerts.

`--json` works in every mode. Each report contains `mode` and `location`, plus `periods`, `days`, `observation`, or `alerts` for the selected mode. Forecast periods include both summary and detailed text when available. Temperature readings carry a numeric `value` and `unit`. Other numeric fields include units in their names, such as `precipitationPercent` and `windMinMph`. Missing readings are `null`; timestamps retain their UTC offset or `Z`. Errors still go to standard error.

Repeat lookups use a private disk cache under `%LOCALAPPDATA%/zipwx` on Windows or `$XDG_CACHE_HOME/zipwx` (default `~/.cache/zipwx`) elsewhere. Entries follow HTTP freshness headers with a one-day cap. ZIP lookups, NOAA historical station searches, and historical daily observations can be reused for 24 hours when the provider supplies no explicit lifetime. Day/night forecasts also expire when their first period ends. Hourly forecasts use the provider’s freshness lifetime and retain earlier readings for HDD calculations. Cache misses and expired entries trigger a fresh request, and an unwritable cache directory still allows network lookups.

Forecasts go to standard output. Errors go to standard error. Exit codes are `0` for success, `1` for lookup or service errors, and `2` for invalid arguments.

## Year-over-year comparisons

`--hdd --yoy` compares forecast heating degree days with observed HDD on the same month and day last year. `--daily --yoy` shows forecast highs and lows, observed highs and lows, and their differences. Both use ZIP-local hourly forecast extrema and station-reported historical daily extrema. A station’s observation day can differ from local midnight. Historical data comes from [NOAA Daily Summaries](https://www.ncei.noaa.gov/access/search/datasets/daily-summaries/).

zipwx considers up to eight nearby station candidates within 80 km and uses one station for the whole comparison. It prefers the most complete matching record, breaking ties by distance. The output identifies the station and distance. A date contributes to both totals only when the forecast is complete and the station reports a usable high and low. February 29 has no prior-year match. Change is forecast minus observed. A zero historical total leaves the percentage change undefined.

Use `--json` for station metadata, paired dates, daily observations and changes, the number of matched days, and matched-period totals. Missing comparisons are `null`. `--metric` converts temperatures and HDD on both sides to Celsius units.

## Local development

```sh
node bin/zipwx.js 02108
npm test
npm pack --dry-run
```

The tests run offline using Node’s built-in test runner. Based on [go-weather-cli](https://github.com/mvogttech/go-weather-cli).
