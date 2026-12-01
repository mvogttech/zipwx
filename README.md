# zipwx

![zipwx](./assets/zipwx.jpg)

Get the National Weather Service forecast for a US ZIP code in your terminal. Requires Node.js 22 or newer. No API key or dependencies.

## Quick start

Run zipwx with a five-digit US ZIP code:

```sh
npx zipwx 02108
```

For unattended scripts, add `--yes` to skip the npm install prompt. [View zipwx on npm](https://www.npmjs.com/package/zipwx)

The default report shows temperature, wind, precipitation chance, and a short forecast for each day and night. Times are local to the ZIP code. The header includes the forecast update time and, when available for the requested date, sunrise and sunset. A dash (—) means a value is unavailable.

## Choose a forecast

Replace `02108` with your ZIP code. Prefix any command below with `npx`, or install the CLI once with `npm install --global zipwx` to use the commands as shown.

| What do you want to know? | Command | What you get |
| --- | --- | --- |
| What’s it like outside now? | `zipwx 02108 --now` | A nearby station’s observation, station name, and reading time. |
| What’s the outlook for the week? | `zipwx 02108 --daily` | One row per date with the daytime high, overnight low, and peak precipitation chance. |
| What’s the forecast for tomorrow? | `zipwx 02108 --day tomorrow --detail` | Full day and night outlooks. You can also use `today` or a date in `YYYY-MM-DD` format. |
| What will the next six hours look like? | `zipwx 02108 --hours 6` | Hourly temperature, wind, precipitation chance, humidity, and dew point. Use `--hourly` for all remaining hours. |
| When is rain or snow likely? | `zipwx 02108 --next-precip 40` | The first stretch of hours with at least a 40% precipitation chance, its local start and end, and the forecast wording. |
| Are there weather alerts? | `zipwx 02108 --alerts` | Active headlines and local expiration times. Add `--detail` for the affected area and official instructions. |
| How much heating demand is forecast? | `zipwx 02108 --hdd` | Daily heating degree days (HDD) and a total across complete days. |
| How does this compare with last year? | `zipwx 02108 --hdd --yoy` | Forecast HDD beside last year’s observed HDD. Use `--daily --yoy` to compare highs and lows. |

## Customize the output

| Option | Example | Effect |
| --- | --- | --- |
| `--detail` | `zipwx 02108 --detail` | Show the full forecast or alert text when available. |
| `--metric` | `zipwx 02108 --daily --metric` | Use Celsius and km/h. |
| `--oneline` | `zipwx 02108 --now --oneline` | Print a compact line for a shell prompt or status bar. |
| `--json` | `zipwx 02108 --hours 6 --json` | Return structured data for scripts. Works in every mode. |
| `--refresh` | `zipwx 02108 --now --refresh` | Bypass the local cache for this run. |
| `--help` | `zipwx --help` | List commands and options. |

To make a ZIP code your default, set `ZIPWX_ZIP` in your shell. Then you can run commands like `zipwx --now`. An explicit ZIP always wins.

| Shell | Set the default for this session |
| --- | --- |
| Bash or Zsh | `export ZIPWX_ZIP=02108` |
| PowerShell | `$env:ZIPWX_ZIP = '02108'` |

## How to read the numbers

**Precipitation.** In the daily view, *peak precip* is the highest chance among the day and night periods starting on that date. For `--next-precip`, choose a whole percentage from 0 to 100. Missing hours or unknown probabilities break a stretch. If none qualifies, zipwx shows how far ahead it checked.

**Current conditions.** zipwx checks up to three stations, nearest first, for a usable reading from the past two hours. If all usable readings are older, it shows the newest and labels it stale. An empty alerts report means the lookup succeeded and returned no active alerts.

**Heating degree days.** For each complete local date, zipwx averages the highest and lowest hourly temperatures and subtracts that mean from 65°F, with a minimum of zero. A high of 50°F and a low of 30°F give a mean of 40°F and **25 °F·days**. The metric equivalent is **13.9 °C·days**, using a base of about 18.33°C. Coverage accounts for 23- and 25-hour daylight-saving days. Partial days are marked and excluded from the total.

**Year-over-year comparisons.** zipwx pairs forecast dates with the same month and day last year. It considers up to eight nearby stations within 80 km, selects the one with the most matching records, and breaks ties by distance. The report names the station. Both totals use only dates with complete hourly forecasts and usable historical highs and lows. February 29 is unpaired. Change is forecast minus observed. Percentage change is unavailable when last year’s total is zero. The forecast uses ZIP-local calendar days, while historical extrema follow the station’s observation day. [NOAA Daily Summaries](https://www.ncei.noaa.gov/access/search/datasets/daily-summaries/)

## Scripting and data sources

To read the first forecast hour’s temperature in a script, request JSON and select `periods[0].temperature`:

```sh
npx --yes zipwx 02108 --hours 1 --json | node -p "JSON.stringify(JSON.parse(require('node:fs').readFileSync(0, 'utf8')).periods[0].temperature)"
```

Example output from Boston:

```json
{"value":41,"unit":"F"}
```

JSON reports include `mode`, `location`, and fields for the selected view. Missing readings are `null`, timestamps include their UTC offset or `Z`, and numeric readings identify their units. For example, `precipitationPercent: 0` means a reported zero. In a precipitation search, `missingHours` counts absent hours and `unavailablePeriods` also includes hours with an unknown probability.

Reports go to standard output and errors go to standard error. Exit codes are `0` for success, `1` for a lookup or service error, and `2` for invalid arguments.

zipwx resolves ZIP coordinates and fetches the forecast for the NWS grid cell at that point. Coverage varies by location. Each request has a ten-second timeout. [ZIP lookup](https://www.zippopotam.us/) · [National Weather Service API](https://www.weather.gov/documentation/services-web-api)

Repeat lookups use a disk cache under `%LOCALAPPDATA%/zipwx` on Windows or `$XDG_CACHE_HOME/zipwx` (default `~/.cache/zipwx`) elsewhere. Cache entries follow provider freshness headers, capped at one day. ZIP lookups and NOAA historical requests can be reused for 24 hours when the provider supplies no lifetime. Day/night forecasts also expire when their first period ends. Hourly views select the current period on each read.

## Local development

From a checkout, run the CLI directly, run the offline tests, or inspect the contents of the npm package:

```sh
node bin/zipwx.js 02108
npm test
npm pack --dry-run
```

## Publishing a release

In the npm package settings, add GitHub Actions as a trusted publisher for `mvogttech/zipwx`. Enter `publish.yml` as the workflow filename, leave the environment blank, and enable direct publishing. GitHub authenticates with a short-lived token. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)

To release a stable version, push the package version bump and publish a GitHub Release for that commit. Use a tag matching the package version, such as `v1.0.2` for version `1.0.2`. The workflow checks the tag, runs the tests, and publishes to npm with provenance. Drafts and prereleases skip publication.

Based on [go-weather-cli](https://github.com/mvogttech/go-weather-cli).
