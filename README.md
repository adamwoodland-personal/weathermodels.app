# Weather Models — weathermodels.app

**Live: <https://weathermodels.app/>** (formerly meanweather.net, which redirects here)

Nine global weather forecast models in one compact table. Each cell shows the **minimum, mean
and maximum** forecast across the models, one row per day, so you can see at a glance where they
agree and where they don't. Free, no account, no adverts, nothing tracked.

## What it does

- **One row per day**, expandable into hourly rows (or 3-hour blocks) with the same
  `min mean max` format. Purple outer numbers mean the models disagree by more than a threshold
  that depends on the column (4 °C for temperature, 5 mm for rain, 40 % for cloud, and so on).
- **All places, today or tomorrow:** with two or more recent places, the first tab ("All") swaps the ten days for one
  row per place, each on its own local day, in the order of the tabs, which can be dragged. A switch moves every row
  between today and tomorrow. It asks Open-Meteo for all of them in one request (three days, only the columns on show), except the earlier runs behind the trend arrows, which are asked for one
  place at a time, three at once, because that server is slow for a list and limits open requests.
- **Quick to flick between places:** a place opened again within five minutes is drawn from memory, and one
  left half-loaded is only asked for what it still lacks. "All" is built from whatever the places have already
  loaded in the last thirty minutes and asks only for the rest. Nothing is stored.
- **Nine models via Open-Meteo:** ECMWF IFS, ECMWF AIFS, NOAA GFS, DWD ICON, Met Office UKMO,
  Météo-France ARPEGE, ECCC GEM, JMA and CMA GRAPES. The "seamless" variants blend each agency's
  regional high-resolution model where one exists, so the same list works worldwide. Switch any
  model off and every cell recomputes.
- **25 columns to choose from**, drag or arrow them into any order: temperature high/low, the
  temperature now (today only: each model's forecast for this moment, not a measurement), feels-like, rain, chance of rain, rain odds, wet hours, snow, wind, wind average, gusts, wind direction
  (circular mean), cloud, low/mid/high cloud (without GEM, whose layers don't match its own total), visibility, humidity, dew point, pressure, sunshine, UV and a "Sky" summary
  (the most common WMO weather code, with how many models agree).
- **Rain odds:** the chance of under 1 mm, 1 to 5 mm and over 5 mm of precipitation in the day,
  from Open-Meteo's ensemble API: every run of the ECMWF IFS (51), ECMWF AIFS (51), GFS (31),
  ICON (40, about a week ahead), GEM (21) and UKMO (18) ensembles. Each run's day total is added up
  from the same 24 local hours as the Rain column; a model's chance is the share of its runs in each
  band, and the cell is the mean of those models, each counted once (pooling the runs would let the
  two 51-run ECMWF ensembles outvote the rest). Fetched only while the column is on show.
- **Trend arrows** on most number columns (High, Low, Feels high/low, Rain, Snow, Wind, Wind avg,
  Gusts, Cloud, Humidity, Dew point, Pressure, Sunshine): whether the models' mean has moved by a
  meaningful amount (1°, 1 mm, 5 km/h, 15% cloud…) since their forecast made three days ahead (or two,
  or one), from Open-Meteo's previous-runs archive. Only the columns on show are fetched; switching
  one on fetches its history.
  Chance, UV, visibility and the cloud layers have none: the archive does not keep them. A model
  counts towards a day's arrow only when both runs have all 24 of its hours and its earlier series is
  not just a copy of its latest run (Open-Meteo fills the hours more than N days after the latest run
  with that run, found by where pressure and humidity start matching it), so only the next few days
  have an arrow.
- **Hover or tap any cell** for every model's value, lowest to highest. Click a column header for
  what it means.
- Place search (Photon / OpenStreetMap, with Open-Meteo's geocoder as fallback), an opt-in
  "Find me", °C/km/h/mm or °F/mph/in, and a shareable URL for any view.

## How it works

- Static files only: the forecast table (`index.html`, `style.css`, `app.js`), the forecast
  accuracy league table (`most-accurate-weather-forecast/index.html`, `accuracy.css`,
  `accuracy.js`), the models guide (`weather-models-explained/index.html`, `models.css`) and the
  30-day forecast (`30-day-forecast/index.html`, `long-range.css`, `long-range.js`). No build step, no backend, no analytics scripts. Everything is served behind a
  strict Content-Security-Policy, so there is no inline JavaScript or CSS.
- The accuracy page scores the nine models for a place entirely in the browser: two more
  keyless Open-Meteo requests, the previous-runs API (each model's forecast made 1–7 days
  ahead) and the archive API pinned to ERA5 reanalysis (what actually happened). ERA5 lags
  about five days, so the scored period ends roughly a week ago. "Days ahead" is per hour (each
  hour comes from the run made that long before it), "wet" means 1 mm or more of precipitation
  (snow counted as melted water), and a day is scored only when every hour of it is there on both
  sides. Both requests have a time limit and are asked again if they stall.
- The 30-day forecast uses Open-Meteo's seasonal API: ECMWF's 46-day forecast (EC46) with all 51
  runs for the daily highs, lows and rain, and the ensemble means for EC46's weekly and SEAS5's
  monthly anomalies. The usual weather comes from ERA5 (2011–2025, a fortnight around each date),
  asked one year at a time and six requests at once to stay inside Open-Meteo's limits. Highs and
  lows are corrected for the model's own bias at the place separately, rain chances by its wet-day
  rate. The day the forecast "knows no more" is the first of three days in a row where the runs'
  spread reaches 80% of the usual spread.
- Four keyless, CORS-enabled Open-Meteo requests per place: daily variables (the table renders
  from this first), hourly variables (fills the expandable rows and the day totals), the
  previous-runs API (trend arrows) and the ensemble API (Rain odds, about 15 KB compressed). All
  models come back in one response each.
- The day totals (rain, snow, sunshine, wet hours) are added up per model from the same hours the
  expanded rows show, so a day always matches its own rows; until the hourly data arrives those
  cells show a dash. Open-Meteo's own daily totals for the 3- and 6-hourly models (ECMWF IFS,
  AIFS, CMA, JMA) cover a window that starts 4–7 hours before local midnight, so they are used
  only if the hourly request fails.
- Aggregation is per cell across whichever models are switched on: arithmetic min/mean/max for
  numbers, a vector (circular) mean for wind direction, the mode for weather codes. In the
  3-hour view rain, snow and sunshine are summed per model and everything else averaged.
- Place, units, step, model toggles and column layout are kept in `localStorage` and mirrored
  into the URL after a `#` (`#at=lat,lon&n=…&cols=…&off=…&units=…&step=…&avg=…`), which the browser never
  sends to the server, so places stay out of its logs (older `?at=` links still open). A link reproduces a view
  exactly, including which models were switched off, but its settings are not saved over the visitor's own: a note
  above the table offers "Use my columns" (or settings), and changing one keeps it. In a browser with nothing saved
  yet they are kept. A change saves only itself, so two open tabs do not undo each other's settings. `tmp=1` shows
  a place without remembering it.
- A first visit starts at the main city of the browser's time zone, from a table in `app.js` built from the tz
  database's `zone.tab`, so no server is asked to choose it. It is shown as a `tmp=1` place, so it joins the
  recent places only if the visitor picks it. Coordinates are kept in `localStorage` only for places in the
  recent list: a temporary place leaves no trace, and removing a place also clears it from the address and
  from the sky-colour and usual-weather caches. "Find me" rounds the position to 0.01° (about 1 km).
- Times are Open-Meteo's: every hour at one fixed UTC offset, the place's offset now, for the whole
  forecast. After a clock change inside the forecast the hours (and day edges) are an hour off local
  time; the place line says so when that happens, and the About section explains it.
- An open tab re-fetches after an hour, or on return after 30 minutes away, and moves the
  current-hour highlight and sky theme each hour; the place line shows when the data arrived.

## Data and licences

- Forecast data: [Open-Meteo](https://open-meteo.com/), CC BY 4.0. Model coverage differs:
  precipitation probability comes from ECMWF IFS, GFS, ICON, UKMO and GEM only; gusts are not
  published by ECMWF AIFS or JMA; UV index is GFS, with UKMO for the next two days in and near the UK; sunshine is not published by JMA.
- Place search: [Photon](https://photon.komoot.io/) by komoot, data © OpenStreetMap contributors.
- Starting places: the [tz database](https://www.iana.org/time-zones)'s `zone.tab` (public domain).
- Code: MIT, see `LICENSE`.

## Privacy

Two things leave your browser, both over HTTPS: the coordinates of the place on show go to
Open-Meteo (forecast, hourly, previous-runs and ensemble requests), and your search text, or your position
rounded to about 1 km if you press "Find me", goes to Photon for the place lookup. The first visit's starting
place is worked out from your time zone inside the page. Nothing else is sent anywhere. There
are no cookies, no accounts and no analytics; settings live in `localStorage` only.

## Development

Serve the folder over HTTP (for example `python -m http.server 8000`) and open
`http://localhost:8000/`. There is nothing to install or build.
