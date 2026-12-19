/* weathermodels.app (formerly meanweather.net) — multi-model forecast table.
 *
 * Three keyless, CORS-enabled Open-Meteo requests per place:
 *   1. daily variables for every model  -> the table renders from this alone (fast first paint)
 *   2. hourly variables for every model -> fills the expandable hour rows (+ is_day for night shading)
 *   3. previous-runs API                 -> what each model forecast 1, 2 and 3 days ahead, for the drift arrows
 *                                           (only for the arrow columns on show; more are fetched when a
 *                                           column is switched on)
 *   4. ensemble API                      -> every run of six models' ensembles, for the Rain odds column
 *                                           (only while that column is on show)
 * Each cell shows min / mean / max across whichever models are switched on (circular mean for wind
 * direction, most-common answer for the weather code). Hover a cell for a tooltip, or tap/click it
 * for the same breakdown in a popover (touch devices have no hover).
 *
 * All the "_seamless" models blend in that agency's regional high-resolution model where one
 * exists, so the same nine sources work anywhere in the world.
 *
 * Everything runs in the browser; place, units, step, source and column choices live in
 * localStorage and are mirrored into the URL so a view can be shared.
 */

(function () {
  'use strict';

  var LS_KEY = 'cw-v3';
  var DAYS = 10;
  var API = 'https://api.open-meteo.com/v1/forecast';
  var PREV_API = 'https://previous-runs-api.open-meteo.com/v1/forecast';
  var LAGS = [1, 2, 3];          // days ahead (Open-Meteo's previous_dayN leads), for the drift comparison
  // a local day's 24 timestamps: Open-Meteo answers at one fixed UTC offset, so every day runs
  // 'T00:00'...'T23:00', even across a clock change and at half-hour offsets (checked 2026-11-19)
  var DAY_HOURS = [];
  for (var hh = 0; hh < 24; hh++) DAY_HOURS.push('T' + (hh < 10 ? '0' : '') + hh + ':00');

  var MODELS = [
    { id: 'ecmwf_ifs025',         name: 'ECMWF IFS',   org: 'Europe',
      full: 'Integrated Forecasting System (IFS), 0.25° global model — European Centre for Medium-Range Weather Forecasts' },
    { id: 'ecmwf_aifs025_single', name: 'ECMWF AIFS',  org: 'Europe, AI',
      full: 'Artificial Intelligence Forecasting System (AIFS Single), 0.25° machine-learning model — European Centre for Medium-Range Weather Forecasts' },
    { id: 'gfs_seamless',         name: 'GFS',         org: 'NOAA, US',
      full: 'Global Forecast System — NOAA National Weather Service, USA. Seamless: HRRR 3 km blended in over the continental US' },
    { id: 'icon_seamless',        name: 'ICON',        org: 'DWD, Germany',
      full: 'Icosahedral Nonhydrostatic model — Deutscher Wetterdienst, Germany. Seamless: ICON-EU and ICON-D2 blended in over Europe and Germany' },
    { id: 'ukmo_seamless',        name: 'UKMO',        org: 'Met Office, UK',
      full: 'Unified Model, global deterministic — UK Met Office. Seamless: UKV 2 km blended in over the British Isles' },
    { id: 'meteofrance_seamless', name: 'ARPEGE',      org: 'Météo-France',
      full: 'Action de Recherche Petite Échelle Grande Échelle (ARPEGE) — Météo-France. Seamless: AROME 1.5 km blended in over France' },
    { id: 'gem_seamless',         name: 'GEM',         org: 'ECCC, Canada',
      full: 'Global Environmental Multiscale model (GDPS) — Environment and Climate Change Canada. Seamless: RDPS and HRDPS blended in over Canada' },
    { id: 'jma_seamless',         name: 'JMA',         org: 'Japan',
      full: 'Global Spectral Model (GSM) — Japan Meteorological Agency. Seamless: MSM 5 km blended in over Japan' },
    { id: 'cma_grapes_global',    name: 'CMA GRAPES',  org: 'China',
      full: 'Global/Regional Assimilation and Prediction System (GRAPES), global — China Meteorological Administration' }
  ];
  var MODEL = {};
  MODELS.forEach(function (m) { MODEL[m.id] = m; });

  /* Rain odds: each model's ensemble (the same model run many times from slightly different starts) on
   * Open-Meteo's ensemble API. `ask` is the name the request uses, `key` the suffix its answer puts on
   * each run's series (precipitation_member07_ncep_gefs_seamless); either is accepted in case Open-Meteo
   * renames one. Runs and reach as found on 2026-12-09: ECMWF IFS 51 runs, 15 days; AIFS 51, 15; GFS
   * (GEFS) 31, 16; ICON-EPS 40, 7.5; GEM 21, 16; UKMO MOGREPS-G 18, about 8-10. ARPEGE, JMA and CMA
   * have no ensemble there. The request is always in millimetres, because the bands are. */
  var ENS_API = 'https://ensemble-api.open-meteo.com/v1/ensemble';
  var ENSEMBLES = {
    ecmwf_ifs025:         { ask: 'ecmwf_ifs025',              key: 'ecmwf_ifs025_ensemble' },
    ecmwf_aifs025_single: { ask: 'ecmwf_aifs025_ensemble',    key: 'ecmwf_aifs025_ensemble' },
    gfs_seamless:         { ask: 'gfs_seamless',              key: 'ncep_gefs_seamless' },
    icon_seamless:        { ask: 'icon_seamless',             key: 'icon_seamless_eps' },
    ukmo_seamless:        { ask: 'ukmo_global_ensemble_20km', key: 'ukmo_global_ensemble_20km' },
    gem_seamless:         { ask: 'gem_global',                key: 'gem_global_ensemble' }
  };
  var ODDS_MM = [1, 5];   // the bands: under 1 mm, 1 to 5 mm, over 5 mm (1 and 5 themselves fall in the middle band)

  /* ---------------- column catalogue ----------------
   * kind   -> unit, formatter and CSS class (see KINDS). `hkind` overrides it for hour rows.
   * wide   -> min–max spread that flags disagreement, in the metric unit Open-Meteo returns
   *           (°C, mm, cm, km/h, %, hPa, seconds); scaled by KINDS[kind].scale for imperial.
   * hwide  -> the same for hour rows, when a different threshold makes sense.
   * drift  -> {agg, thr, words}: how to fold a previous run's hours into a day value (max, min,
   *           sum or mean), the change in the models' mean (metric units) that earns an arrow, and
   *           the [up, down] words for the trend line ("warmer"/"cooler" by default for temperatures).
   *           Only variables Open-Meteo's previous-runs archive keeps can have one: it has no
   *           precipitation_probability or uv_index, and wet hours, wind direction and the weather
   *           code are not up/down quantities.
   * omit   -> model ids whose values this column leaves out, for a model whose figures do not hold
   *           together (dropped as the hourly answer is read, so its hour rows and day value go too).
   * desc   -> the header tooltip and the Columns panel text.
   */
  function round(v) { return String(Math.round(v)); }
  // Models stop counting visibility at different distances (GFS 24.1 km, UKMO and ICON about 26-39, CMA 30),
  // so everything from 20 km (12.4 miles) up is one "clear" value and the spread compares real differences.
  var VIS_CAP = 20;
  function visCap(imp) { return imp ? VIS_CAP * 0.6214 : VIS_CAP; }

  var KINDS = {
    temp:   { cls: 'deg', sign: '°', scale: 1.8,      agg: 'mean', unit: function (imp) { return imp ? '°F' : '°C'; }, fmt: round },
    precip: { cls: 'mm',  sign: '',  scale: 1 / 25.4, agg: 'sum',  unit: function (imp) { return imp ? 'in' : 'mm'; },
              fmt: function (v, imp) { return imp ? (v < 1 ? v.toFixed(2) : v.toFixed(1)) : (v < 10 ? v.toFixed(1) : round(v)); } },
    snow:   { cls: 'mm',  sign: '',  scale: 1 / 2.54, agg: 'sum',  unit: function (imp) { return imp ? 'in' : 'cm'; }, fmt: function (v) { return v.toFixed(1); } },
    pct:    { cls: 'pct', sign: '',  scale: 1,        agg: 'mean', unit: function () { return '%'; }, fmt: round },
    hours:  { cls: 'pct', sign: '',  scale: 1,        agg: 'mean', unit: function () { return 'h'; }, fmt: round },
    speed:  { cls: 'spd', sign: '',  scale: 0.6214,   agg: 'mean', unit: function (imp) { return imp ? 'mph' : 'km/h'; }, fmt: round },
    hpa:    { cls: 'hpa', sign: '',  scale: 1,        agg: 'mean', unit: function () { return 'hPa'; }, fmt: round },
    sunH:   { cls: 'sun', sign: '',  scale: 1,        agg: 'sum',  unit: function () { return 'h'; }, fmt: function (v) { return (v / 3600).toFixed(1); } },
    sunMin: { cls: 'sun', sign: '',  scale: 1,        agg: 'sum',  unit: function () { return 'min'; }, fmt: function (v) { return round(v / 60); } },
    uv:     { cls: 'pct', sign: '',  scale: 1,        agg: 'mean', unit: function () { return 'index'; }, fmt: function (v) { return v.toFixed(1); } },
    // visibility, held in km or miles (see clean) and capped at VIS_CAP, which shows as "20+" / "12+"
    dist:   { cls: 'mm',  sign: '',  scale: 0.6214,   agg: 'min',  unit: function (imp) { return imp ? 'mi' : 'km'; },
              fmt: function (v, imp) { return v >= visCap(imp) - 1e-9 ? (imp ? '12+' : '20+') : v < 0.05 ? '<0.1' : v < 9.95 ? v.toFixed(1) : String(Math.max(10, Math.floor(v))); } },   // "<0.1", not "0.0" (fog under 50 m is not zero); floor, so 19.6 never reads as the cap; 9.95-9.99 rounds to 10 as toFixed would
    // Rain odds: three chances per day (see ODDS_MM); the header's small line names the bands
    odds:   { cls: 'odds', odds: true, agg: 'mean', unit: function (imp) { return imp ? '<.04 · .04–.2 · >.2 in' : '<1 · 1–5 · >5 mm'; } },
    dir:    { cls: 'dir', circular: true, agg: 'dir', unit: function () { return 'from'; } },
    code:   { cls: 'code', categorical: true, agg: 'mode', unit: function () { return ''; } }
  };

  var COLUMNS = [
    { key: 'high',      label: 'High',       kind: 'temp',   daily: 'temperature_2m_max',            hourly: 'temperature_2m',            wide: 4,
      drift: { agg: 'max', thr: 1 },
      desc: 'Highest air temperature of the day, 2 m above ground. Hour rows show the temperature for that hour. The small arrow shows whether the models’ mean has moved by 1° or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'low',       label: 'Low',        kind: 'temp',   daily: 'temperature_2m_min',            hourly: 'temperature_2m',            wide: 4,
      drift: { agg: 'min', thr: 1 },
      desc: 'Lowest air temperature of the day, 2 m above ground. Hour rows show the temperature for that hour. The small arrow shows whether the models’ mean has moved by 1° or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'feelsHigh', label: 'Feels high', kind: 'temp',   daily: 'apparent_temperature_max',      hourly: 'apparent_temperature',      wide: 4,
      drift: { agg: 'max', thr: 1 },
      desc: 'Highest "feels like" temperature: air temperature adjusted for humidity, wind and sunshine. The small arrow shows whether the models’ mean has moved by 1° or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'feelsLow',  label: 'Feels low',  kind: 'temp',   daily: 'apparent_temperature_min',      hourly: 'apparent_temperature',      wide: 4,
      drift: { agg: 'min', thr: 1 },
      desc: 'Lowest "feels like" temperature: air temperature adjusted for humidity, wind and sunshine. The small arrow shows whether the models’ mean has moved by 1° or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'rain',      label: 'Rain',       kind: 'precip', daily: 'precipitation_sum',             hourly: 'precipitation',             wide: 5, hwide: 2,
      drift: { agg: 'sum', thr: 1, words: ['wetter', 'drier'] },
      desc: 'Total precipitation for the day: rain, showers and melted snow. Hour rows show the amount falling in that hour. The small arrow shows whether the models’ mean has moved by 1 mm or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'pop',       label: 'Chance',     kind: 'pct',    daily: 'precipitation_probability_max', hourly: 'precipitation_probability', wide: 40,
      desc: 'Chance of at least 0.1 mm of precipitation in an hour, from each model’s ensemble spread. The day value is the wettest hour’s chance. Only ECMWF IFS, GFS, ICON, UKMO and GEM publish it.' },
    // Rain odds: built from every run of six ensembles (loadEns, attachEns), not from the forecast API.
    // `after`: a returning visitor's saved view gets it next to Chance, switched on if Chance is (load).
    { key: 'rainOdds',  label: 'Rain odds',  kind: 'odds',   daily: 'rain_odds', ens: true,          hourly: null,                        wide: 40, after: 'pop',
      desc: 'The chance of under 1 mm, 1 to 5 mm and over 5 mm of precipitation in the whole day, snow counted as its melted water (under 0.04, 0.04 to 0.2 and over 0.2 inches). Each model with an ensemble runs many times from slightly different starting points; the chance is the share of its runs that give the day that much, and the cell shows the mean of those models, each counted once. Six models have one: ECMWF IFS (51 runs), ECMWF AIFS (51), GFS (31), ICON (40, about a week ahead), GEM (21) and UKMO (18). The bar shows the same three chances. Chance, beside it, is the wettest single hour’s chance of any precipitation. Purple when the models’ chance of 1 mm or more differs by 40 points or more. Day rows only.' },
    { key: 'wetHours',  label: 'Wet hours',  kind: 'hours',  daily: 'precipitation_hours',           hourly: null,                        wide: 4,
      desc: 'Number of hours in the day with measurable precipitation. Day rows only.' },
    { key: 'snow',      label: 'Snow',       kind: 'snow',   daily: 'snowfall_sum',                  hourly: 'snowfall',                  wide: 3, hwide: 1,
      drift: { agg: 'sum', thr: 1, words: ['more snow', 'less snow'] },
      desc: 'Snowfall depth for the day, about 7× the water equivalent. The small arrow shows whether the models’ mean has moved by 1 cm or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'wind',      label: 'Wind',       kind: 'speed',  daily: 'wind_speed_10m_max',            hourly: 'wind_speed_10m',            wide: 15,
      drift: { agg: 'max', thr: 5, words: ['windier', 'calmer'] },
      desc: 'Highest sustained wind speed of the day at 10 m (10-minute average, not gusts). The small arrow shows whether the models’ mean has moved by 5 km/h or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'windMean',  label: 'Wind avg',   kind: 'speed',  daily: 'wind_speed_10m_mean',           hourly: 'wind_speed_10m',            wide: 15,
      drift: { agg: 'mean', thr: 4, words: ['windier', 'calmer'] },
      desc: 'Average sustained wind speed over the day at 10 m. The small arrow shows whether the models’ mean has moved by 4 km/h or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'gust',      label: 'Gusts',      kind: 'speed',  daily: 'wind_gusts_10m_max',            hourly: 'wind_gusts_10m',            wide: 20,
      drift: { agg: 'max', thr: 8, words: ['stronger gusts', 'weaker gusts'] },
      desc: 'Strongest gust of the day at 10 m. Not published by ECMWF AIFS or JMA. The small arrow shows whether the models’ mean has moved by 8 km/h or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'windDir',   label: 'Wind dir',   kind: 'dir',    daily: 'wind_direction_10m_dominant',   hourly: 'wind_direction_10m',        wide: 90,
      desc: 'Where the wind comes from. The arrow flies with the wind (a north wind points down the page); the outer letters are the most anticlockwise and clockwise models, and the tooltip lists each one. Purple when they span 90° or more.' },
    { key: 'cloud',     label: 'Cloud',      kind: 'pct',    daily: 'cloud_cover_mean',              hourly: 'cloud_cover',               wide: 40,
      drift: { agg: 'mean', thr: 15, words: ['cloudier', 'clearer'] },
      desc: 'Total cloud cover as a share of the sky, averaged over the day. The small arrow shows whether the models’ mean has moved by 15% or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    // The three layers: Open-Meteo has no daily value for them, so the day is the mean of its own hours
    // (fromHours), and its archive of earlier runs keeps none, so no trend arrow. GEM is left out: its
    // high cloud stays near 0 where the others reach 86-100%, and its low cloud can read 57% beside a
    // total of 3% (checked at London, New York and Brisbane, 2026-11-18), so it set every cell's minimum
    // and flagged a disagreement on any day with high cloud.
    { key: 'cloudLow',  label: 'Low cloud',  kind: 'pct',    daily: 'cloud_cover_low_mean', fromHours: true, hourly: 'cloud_cover_low',  wide: 40, omit: ['gem_seamless'],
      desc: 'Low cloud and fog, up to about 3 km: the grey layers that hide the sun and bring drizzle. Averaged over the day’s hours. The layers overlap as seen from the ground, so the three do not add up to the total Cloud. GEM is left out: its layers do not match its own total.' },
    { key: 'cloudMid',  label: 'Mid cloud',  kind: 'pct',    daily: 'cloud_cover_mid_mean', fromHours: true, hourly: 'cloud_cover_mid',  wide: 40, omit: ['gem_seamless'],
      desc: 'Mid-level cloud, about 3 to 8 km up: sheets and patches that often dim the sun to a pale disc. Averaged over the day’s hours. The layers overlap as seen from the ground, so the three do not add up to the total Cloud. GEM is left out: its layers do not match its own total.' },
    { key: 'cloudHigh', label: 'High cloud', kind: 'pct',    daily: 'cloud_cover_high_mean', fromHours: true, hourly: 'cloud_cover_high', wide: 40, omit: ['gem_seamless'],
      desc: 'High cloud above about 8 km: thin ice cloud such as cirrus, which the sun often shines through. Averaged over the day’s hours. The layers overlap as seen from the ground, so the three do not add up to the total Cloud. GEM is left out: its layers do not match its own total.' },
    // Only four models publish visibility, and Open-Meteo has no daily value: the day shows its lowest hour.
    { key: 'vis',       label: 'Visibility', kind: 'dist',   daily: 'visibility_min_day', fromHours: true, hourly: 'visibility', wide: 10,
      desc: 'How far you can see: the day shows its lowest hour, the hour rows each hour’s figure. Under 1 km (0.6 miles) is fog. Only GFS, UKMO, CMA GRAPES and, over Europe, ICON publish it. The models stop counting at different distances, so anything from 20 km (12 miles) up shows as 20+ (12+).' },
    { key: 'humidity',  label: 'Humidity',   kind: 'pct',    daily: 'relative_humidity_2m_mean',     hourly: 'relative_humidity_2m',      wide: 25,
      drift: { agg: 'mean', thr: 8, words: ['more humid', 'less humid'] },
      desc: 'Relative humidity at 2 m, averaged over the day. The small arrow shows whether the models’ mean has moved by 8% or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'dew',       label: 'Dew point',  kind: 'temp',   daily: 'dew_point_2m_mean',             hourly: 'dew_point_2m',              wide: 4,
      drift: { agg: 'mean', thr: 1, words: ['higher', 'lower'] },
      desc: 'Dew point at 2 m, averaged over the day. Above about 18 °C (64 °F) feels muggy. The small arrow shows whether the models’ mean has moved by 1° or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'pressure',  label: 'Pressure',   kind: 'hpa',    daily: 'pressure_msl_mean',             hourly: 'pressure_msl',              wide: 6,
      drift: { agg: 'mean', thr: 3, words: ['higher', 'lower'] },
      desc: 'Atmospheric pressure reduced to sea level, averaged over the day. The small arrow shows whether the models’ mean has moved by 3 hPa or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'sun',       label: 'Sunshine',   kind: 'sunH',   hkind: 'sunMin', daily: 'sunshine_duration', hourly: 'sunshine_duration',   wide: 10800, hwide: 1800,
      drift: { agg: 'sum', thr: 3600, words: ['more sunshine', 'less sunshine'] },
      desc: 'Hours of direct sunshine in the day (minutes in the hour rows). Not published by JMA. The small arrow shows whether the models’ mean has moved by 1 hour or more since their forecast made three days ahead (or two, or one); only the next few days have one.' },
    { key: 'uv',        label: 'UV',         kind: 'uv',     daily: 'uv_index_max',                  hourly: 'uv_index',                  wide: 3,
      desc: 'Peak clear-sky UV index. GFS is the only model that publishes it, so the cell shows that single value instead of a min–mean–max spread.' },
    { key: 'sky',       label: 'Sky',        kind: 'code',   daily: 'weather_code',                  hourly: 'weather_code',
      desc: 'The most common weather summary across the models (WMO code); the day value is each model’s most severe hour. Hover or tap for what every model says.' }
  ];
  var COL = {};
  COLUMNS.forEach(function (c) { COL[c.key] = c; });
  var DEFAULT_COLS = ['high', 'low', 'rain', 'pop', 'rainOdds', 'wind', 'sky'];
  var DAILY_VARS = uniq(COLUMNS.map(function (c) { return c.daily; }));
  // what the daily request asks for: the fromHours and ensemble names are this page's own, not Open-Meteo's
  var API_DAILY_VARS = uniq(COLUMNS.filter(function (c) { return !c.fromHours && !c.ens; }).map(function (c) { return c.daily; }));
  var HOURLY_VARS = uniq(COLUMNS.map(function (c) { return c.hourly; }));
  var HKIND = {};   // hourly variable -> kind name (for 3-hour aggregation)
  COLUMNS.forEach(function (c) { if (c.hourly && !HKIND[c.hourly]) HKIND[c.hourly] = c.hkind || c.kind; });
  var OMIT = {};    // hourly variable -> {modelId: true} for the models a column leaves out (`omit`)
  COLUMNS.forEach(function (c) {
    (c.omit || []).forEach(function (id) { (OMIT[c.hourly] = OMIT[c.hourly] || {})[id] = true; });
  });
  // amounts can come back a hair negative from Open-Meteo's interpolation of accumulated fields
  var CLAMP0 = {};
  COLUMNS.forEach(function (c) {
    if (c.kind === 'precip' || c.kind === 'snow') { CLAMP0[c.daily] = true; if (c.hourly) CLAMP0[c.hourly] = true; }
  });
  function clean(v, name) {
    // visibility arrives in metres, or feet when the page asks for imperial units
    if (name === 'visibility') return Math.min(v / (imperial() ? 5280 : 1000), visCap(imperial()));
    return CLAMP0[name] && v < 0 ? 0 : v;
  }

  // Day totals are added up from the day's own hours, not taken from Open-Meteo's daily answer.
  // For the 3- and 6-hourly models (ECMWF IFS, AIFS, CMA, JMA) its daily total covers a window that
  // starts 4-7 hours before local midnight, so rain moved between days and a day's figure did not
  // match its own hour rows (found 2026-10-24); for the hourly models the two agree exactly. Until
  // the hourly data arrives these cells show a dash. Wet hours counts the hours with any precipitation,
  // which is how Open-Meteo counts them. The cloud layers (fromHours) have no daily value at all, so
  // theirs is the mean of the day's hours, and they stay dashes if the hourly request fails.
  // dailyVar -> {from: hourlyVar, count, mean}
  var FROM_HOURS = {};
  COLUMNS.forEach(function (c) {
    if (c.hourly && KINDS[c.kind].agg === 'sum') FROM_HOURS[c.daily] = { from: c.hourly };
    if (c.fromHours) FROM_HOURS[c.daily] = { from: c.hourly, mean: KINDS[c.kind].agg === 'mean', min: KINDS[c.kind].agg === 'min' };
  });
  FROM_HOURS.precipitation_hours = { from: 'precipitation', count: true };

  var COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  var WMO = {
    0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog',
    51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
    71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains',
    80: 'Light showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers',
    95: 'Thunderstorm', 96: 'Thunder, hail', 99: 'Thunder, hail'
  };

  var DEFAULT_PLACE = { name: 'Sydney', where: 'New South Wales, Australia', lat: -33.8688, lon: 151.2093 };

  var MAX_PLACES = 10;       // recent-places tabs kept

  var state = {
    place: null,          // the active entry of `places`, or a temporary one (temp: a tmp=1 link, the first visit's starting place, a removed place)
    savedPlace: null,     // the last remembered place, kept when a temporary one is showing
    places: [],           // [{name, where, lat, lon, used}] in the order added
    units: 'metric',      // 'metric' | 'imperial'
    step: 3,              // hours per row when a day is expanded: 3 (default) or 1
    avg: 'mean',          // the middle number: 'mean' | 'median' (saved + in the URL)
    mode: 'colour',       // 'colour' (theme follows the current sky) | 'dark' (saved, not in the URL)
    enabled: {},          // model id -> boolean
    cols: [],             // [{key, on}] in display order
    data: null,           // see normaliseDaily(); hours + prev attached later
    hourlyReady: false,
    prevReady: false,     // no earlier-run request in flight
    prevVars: {},         // hourly variable -> true once its earlier runs are fetched for this place
    prevPending: {},      // hourly variable -> true while its request is in flight
    prevFailed: {},       // hourly variable -> the error, while its earlier runs have failed to arrive (asked for again)
    prevAgain: 0,         // automatic re-tries of the earlier runs for this place
    prevDue: false,       // a re-try of the earlier runs came due while the tab was hidden: it runs when the tab is shown
    hourlyError: null,    // sticks until the next refresh, even after the trend request succeeds
    ensState: '',         // the ensemble runs for Rain odds: '' not asked for yet, 'wait' in flight, 'done', 'fail'
    fetchedAt: 0,         // when the daily forecast last arrived (drives the 'updated' note and re-fetching)
    nowShown: '',         // the hour key the table was last rendered for
    open: {},             // date -> boolean (expanded)
    again: 0,             // automatic re-tries since the forecast last arrived (or was asked for by hand)
    againDue: false,      // a re-try came due while the tab was hidden: it runs when the tab is shown
    token: 0              // bumps on every refresh; stale responses are dropped
  };

  var $ = function (sel) { return document.querySelector(sel); };
  function imperial() { return state.units === 'imperial'; }
  function visibleCols() {
    return state.cols.filter(function (c) { return c.on; }).map(function (c) { return COL[c.key]; });
  }
  function uniq(arr) {
    var out = [];
    arr.forEach(function (x) { if (x && out.indexOf(x) < 0) out.push(x); });
    return out;
  }

  /* ---------------- recent places ---------------- */

  function samePlace(a, b) {
    return Math.abs(a.lat - b.lat) < 0.0005 && Math.abs(a.lon - b.lon) < 0.0005;
  }

  // add (or touch) a place in the tab list and return the stored entry
  function rememberPlace(p) {
    var hit = state.places.filter(function (x) { return samePlace(x, p); })[0];
    if (hit) {
      hit.used = Date.now();
      if (p.name && p.name !== 'Your location') { hit.name = p.name; hit.where = p.where || hit.where; }
      return hit;
    }
    var entry = { name: p.name || '', where: p.where || '', lat: +p.lat, lon: +p.lon, used: Date.now() };
    state.places.push(entry);
    while (state.places.length > MAX_PLACES) {
      var oldest = null;
      state.places.forEach(function (x) { if (x !== entry && (!oldest || x.used < oldest.used)) oldest = x; });
      state.places.splice(state.places.indexOf(oldest), 1);
    }
    return entry;
  }

  function forgetPlace(i) {
    var gone = state.places[i];
    if (!gone) return;
    state.places.splice(i, 1);
    forgetCaches(gone);
    if (gone === state.place) {
      var next = state.places[i - 1] || state.places[i] || null;
      if (next) { setPlace(next); return; }   // saves + refreshes
      // nothing left: keep showing this forecast as a temporary place, so nothing gets saved back, and take it
      // out of the address too (gone), so a reload does not bring it back
      state.place = { name: gone.name, where: gone.where, lat: gone.lat, lon: gone.lon, temp: true, gone: true };
      state.savedPlace = null;
      save();
      renderPlace();
      return;
    }
    save();
    renderTabs();
  }

  // Coordinates go into this browser's storage only for a place in the recent list: a temporary place (a tmp=1
  // link, the first visit's starting place, a removed place still on show) leaves no trace there, and removing
  // a place takes it out of the colour-theme cache (cw-sky-v1) and the 30-day page's usual-weather cache
  // (cw-30-norm-v1) as well. Kept in step with accuracy.js and long-range.js (2026-12-14).
  function kept(p) {
    return !!p && state.places.some(function (x) { return samePlace(x, p); });
  }
  function forgetCaches(p) {
    try {
      var s = JSON.parse(localStorage.getItem('cw-sky-v1') || 'null');
      if (s && samePlace(s, p)) localStorage.removeItem('cw-sky-v1');
      var n = JSON.parse(localStorage.getItem('cw-30-norm-v1') || '[]');
      if (Array.isArray(n) && n.some(function (x) { return x && samePlace(x, p); })) {
        localStorage.setItem('cw-30-norm-v1', JSON.stringify(n.filter(function (x) { return x && !samePlace(x, p); })));
      }
    } catch (e) { /* private mode etc. */ }
  }

  /* ---------------- persistence + URL ---------------- */

  function defaultCols() {
    return COLUMNS.map(function (c) { return { key: c.key, on: DEFAULT_COLS.indexOf(c.key) >= 0 }; });
  }

  function colsFromKeys(keys) {
    var seen = {}, out = [];
    keys.forEach(function (k) { if (COL[k] && !seen[k]) { seen[k] = true; out.push({ key: k, on: true }); } });
    COLUMNS.forEach(function (c) { if (!seen[c.key]) out.push({ key: c.key, on: false }); });
    return out;
  }

  function load() {
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); } catch (e) { saved = null; }
    saved = saved || {};
    state.places = (saved.places || []).filter(function (p) {
      return p && isFinite(+p.lat) && isFinite(+p.lon);
    }).map(function (p) {
      return { name: p.name || '', where: p.where || '', lat: +p.lat, lon: +p.lon, used: +p.used || 0 };
    });
    state.place = null;
    if (saved.place && isFinite(+saved.place.lat)) {
      state.place = state.places.filter(function (p) { return samePlace(p, saved.place); })[0] || null;
      if (!state.place) { state.place = rememberPlace(saved.place); }
    }
    state.savedPlace = state.place;
    state.units = saved.units === 'imperial' ? 'imperial' : 'metric';
    state.step = saved.step === 1 ? 1 : 3;
    state.avg = saved.avg === 'median' ? 'median' : 'mean';
    state.mode = saved.mode === 'dark' ? 'dark' : 'colour';
    MODELS.forEach(function (m) {
      state.enabled[m.id] = !(saved.enabled && saved.enabled[m.id] === false);
    });
    var seen = {};
    state.cols = [];
    (saved.cols || []).forEach(function (c) {
      if (COL[c.key] && !seen[c.key]) { seen[c.key] = true; state.cols.push({ key: c.key, on: !!c.on }); }
    });
    COLUMNS.forEach(function (c) {
      if (seen[c.key]) return;
      // a saved view that predates a column with `after` gets it beside that column, shown if that one is
      var next = saved.cols && c.after ? state.cols.findIndex(function (x) { return x.key === c.after; }) : -1;
      if (next >= 0) state.cols.splice(next + 1, 0, { key: c.key, on: state.cols[next].on });
      else state.cols.push({ key: c.key, on: !saved.cols && DEFAULT_COLS.indexOf(c.key) >= 0 });
    });

    // a shared link overrides the saved view
    var q = linkParams();
    var at = (param(q, 'at') || '').split(',');
    if (at.length === 2 && isFinite(+at[0]) && isFinite(+at[1])) {
      var linked = { name: param(q, 'n') || (+at[0]).toFixed(2) + ', ' + (+at[1]).toFixed(2), where: param(q, 'w') || '', lat: +at[0], lon: +at[1] };
      if (q.get('tmp') === '1') { linked.temp = true; state.place = linked; }   // e.g. nearest.land's "Weather here": show, don't remember
      else { state.place = rememberPlace(linked); state.savedPlace = state.place; }
    }
    if (q.get('units') === 'imperial' || q.get('units') === 'metric') state.units = q.get('units');
    if (q.get('step') === '3' || q.get('step') === '1') state.step = +q.get('step');
    if (q.get('avg') === 'median' || q.get('avg') === 'mean') state.avg = q.get('avg');
    if (q.has('cols')) state.cols = colsFromKeys(param(q, 'cols') ? param(q, 'cols').split(',') : []);
    if (q.has('off')) {   // models switched off, so a shared link reproduces the sender's numbers
      var offIds = param(q, 'off').split(',');
      MODELS.forEach(function (m) { state.enabled[m.id] = offIds.indexOf(m.id) < 0; });
    }
  }

  // The view rides in the address after a "#", which the browser never sends to the server, so a place
  // stays out of the CloudFront logs (changed 2026-12-14; it used to be a "?" query). Older "?" links still
  // open: both are read, the "#" winning, and syncUrl rewrites the address as a "#" one without the "?".
  // Kept in step with accuracy.js, long-range.js and theme-boot.js.
  function linkParams() {
    var q = new URLSearchParams(location.search);
    new URLSearchParams(location.hash.slice(1)).forEach(function (v, k) { q.set(k, v); });
    return q;
  }
  // A "#" address is the same page to the browser, so a link pasted over it (or a change typed into it) does
  // not reload. Reload when the "#" holds a view other than the one this page last wrote; the skip link's
  // "#main" has no at= and is left alone.
  var lastHash = location.hash;
  window.addEventListener('hashchange', function () {
    if (location.hash !== lastHash && new URLSearchParams(location.hash.slice(1)).has('at')) location.reload();
  });

  // A link query value, with up to two extra layers of %-encoding undone. Some apps encode a pasted link again
  // (Windows 11 Notepad turns "%2C" into "%252C", found 2026-11-22), and then "at" no longer splits on its comma, so
  // the link opened the visitor's saved place or a guess instead. syncUrl then writes the link back cleanly.
  // Kept in step with accuracy.js's param() and theme-boot.js.
  function param(q, k) {
    var v = q.get(k);
    for (var i = 0; v && i < 2 && /%[0-9A-Fa-f]{2}/.test(v); i++) {
      try { v = decodeURIComponent(v); } catch (e) { break; }
    }
    return v;
  }

  function save() {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        place: state.place && state.place.temp ? state.savedPlace : state.place, places: state.places,
        units: state.units, step: state.step, avg: state.avg, mode: state.mode,
        enabled: state.enabled, cols: state.cols
      }));
    } catch (e) { /* private mode etc. — fine */ }
    syncUrl();
  }

  function syncUrl() {
    if (!state.place) return;
    var q = new URLSearchParams();
    if (!state.place.gone) {   // a removed place still on show stays out of the address
      q.set('at', state.place.lat.toFixed(4) + ',' + state.place.lon.toFixed(4));
      if (state.place.name) q.set('n', state.place.name);
      if (state.place.where) q.set('w', state.place.where);
    }
    var vis = state.cols.filter(function (c) { return c.on; }).map(function (c) { return c.key; });
    if (vis.join(',') !== DEFAULT_COLS.join(',')) q.set('cols', vis.join(','));
    var off = MODELS.filter(function (m) { return !state.enabled[m.id]; }).map(function (m) { return m.id; });
    if (off.length) q.set('off', off.join(','));
    if (imperial()) q.set('units', 'imperial');
    if (state.step === 1) q.set('step', '1');
    if (state.avg === 'median') q.set('avg', 'median');
    if (state.place.temp && !state.place.gone) q.set('tmp', '1');
    var s = q.toString();
    try { history.replaceState(null, '', location.pathname + (s ? '#' + s : '')); lastHash = location.hash; } catch (e) { /* file:// etc. */ }
  }

  /* ---------------- fetching ---------------- */

  function baseUrl(api, place) {
    var u = new URL(api);
    u.searchParams.set('latitude', place.lat);
    u.searchParams.set('longitude', place.lon);
    u.searchParams.set('timezone', 'auto');
    u.searchParams.set('forecast_days', String(DAYS));
    u.searchParams.set('models', MODELS.map(function (m) { return m.id; }).join(','));
    if (imperial()) {
      u.searchParams.set('temperature_unit', 'fahrenheit');
      u.searchParams.set('wind_speed_unit', 'mph');
      u.searchParams.set('precipitation_unit', 'inch');
    }
    return u;
  }

  /* Open-Meteo answers in about a second, but a new connection to its server sometimes stalls: it
   * opens, then nothing comes back until it is reset many seconds later (a regional server dropping
   * connections did this for days in November 2026, open-meteo/open-meteo issue 2329), and with no
   * limit here the page sat waiting for as long as the browser cared to. So:
   * - A request that has had no answer after HEDGE_MS is asked again alongside the first, up to
   *   TRIES at once, and the first good answer wins; the rest are dropped. In Chrome and Firefox a
   *   second request gets a connection of its own, so one stalled connection costs HEDGE_MS.
   * - Some browsers instead queue the second request behind the connection still being made (the
   *   WebKit build the tests run does). So after WAVE_MS with no answer everything waiting is
   *   dropped, which lets go of that connection, and the asking starts afresh.
   * - One that fails outright is asked again after PAUSE_MS. A refusal (400s: a bad request, the
   *   rate limit) is not asked again.
   * - After GIVE_UP_MS with no answer, or when every asking of a wave has failed, the request fails
   *   with `again` set, which tells loadFailed() that Open-Meteo is in trouble and worth asking later.
   * `cache: 'no-store'`: the answers carry no caching headers anyway, and a browser can hold a
   * second request for the same address in a queue behind the first while its cache entry is open. */
  var HEDGE_MS = 2500, TRIES = 3, WAVE_MS = 7500, PAUSE_MS = 700, GIVE_UP_MS = 20000;

  function getJson(u, what) {
    var url = u.toString();
    return new Promise(function (resolve, reject) {
      var ctls = [], wave = 0, started = 0, live = 0, over = false, hedge = null, next = null, limit = null;
      function drop() {
        ctls.forEach(function (c) { try { c.abort(); } catch (e) { /* settled already */ } });
        ctls = [];
      }
      function end(fn, v) {
        if (over) return;
        over = true;
        clearTimeout(hedge); clearTimeout(next); clearTimeout(limit);
        drop();
        fn(v);
      }
      function quiet() { var e = new Error('Open-Meteo is not answering'); e.again = true; return e; }
      function attempt() {
        if (over || started >= TRIES) return;
        var mine = wave;
        started++; live++;
        var ctl = window.AbortController ? new AbortController() : null;
        if (ctl) ctls.push(ctl);
        clearTimeout(hedge);
        if (started < TRIES) hedge = setTimeout(attempt, HEDGE_MS);
        fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
          if (!r.ok) { var e = new Error(what + ' answered ' + r.status); e.status = r.status; throw e; }
          return r.json();
        }).then(function (j) { end(resolve, j); }, function (e) {
          if (over || mine !== wave) return;   // dropped with its wave
          live--;
          if (e.status >= 400 && e.status < 500) { end(reject, e); return; }
          if (started < TRIES) { clearTimeout(hedge); hedge = setTimeout(attempt, PAUSE_MS); return; }
          if (!live) { if (e.status) e.again = true; end(reject, e.status ? e : quiet()); }
        });
      }
      function afresh() {
        if (over) return;
        wave++;
        drop();
        started = live = 0;
        attempt();
      }
      next = setTimeout(afresh, WAVE_MS);
      limit = setTimeout(function () { end(reject, quiet()); }, GIVE_UP_MS);
      attempt();
    });
  }

  function fetchDaily(place) {
    var u = baseUrl(API, place);
    u.searchParams.set('daily', API_DAILY_VARS.join(','));
    return getJson(u, 'Open-Meteo');
  }

  function fetchHourly(place) {
    var u = baseUrl(API, place);
    u.searchParams.set('hourly', HOURLY_VARS.concat(['is_day']).join(','));
    return getJson(u, 'Open-Meteo hourly');
  }

  function fetchPrev(place, hourlyVars) {
    var vars = [];
    uniq(hourlyVars.concat(RUN_ID_VARS)).forEach(function (v) {   // RUN_ID_VARS: see sameRunFrom
      vars.push(v);
      LAGS.forEach(function (l) { vars.push(v + '_previous_day' + l); });
    });
    var u = baseUrl(PREV_API, place);
    u.searchParams.set('hourly', vars.join(','));
    return getJson(u, 'Previous runs');
  }

  // every run of the six ensembles, hourly precipitation in mm (about 15 KB compressed for 10 days)
  function fetchEns(place) {
    var u = new URL(ENS_API);
    u.searchParams.set('latitude', place.lat);
    u.searchParams.set('longitude', place.lon);
    u.searchParams.set('timezone', 'auto');
    u.searchParams.set('forecast_days', String(DAYS));
    u.searchParams.set('hourly', 'precipitation');
    u.searchParams.set('models', Object.keys(ENSEMBLES).map(function (id) { return ENSEMBLES[id].ask; }).join(','));
    return getJson(u, 'Open-Meteo ensembles');
  }

  /* Place search: Photon (OpenStreetMap) first, Open-Meteo's GeoNames geocoder as fallback. */

  function geocodeOpenMeteo(q) {
    var u = new URL('https://geocoding-api.open-meteo.com/v1/search');
    u.searchParams.set('name', q);
    u.searchParams.set('count', '8');
    u.searchParams.set('language', 'en');
    u.searchParams.set('format', 'json');
    return getJson(u, 'Geocoder').then(function (j) {
      return (j.results || []).map(function (r) {
        var where = [r.admin1, r.country].filter(Boolean).join(', ');
        return { name: r.name, where: where, type: '', lat: r.latitude, lon: r.longitude };
      });
    });
  }

  function photonPlace(f) {
    var p = f.properties || {};
    var name = p.name || [p.housenumber, p.street].filter(Boolean).join(' ') || p.city || p.state || p.country || '?';
    var where = [];
    [p.district, p.locality, p.city, p.county, p.state, p.country].forEach(function (x) {
      if (x && x !== name && where.indexOf(x) < 0) where.push(x);
    });
    var type = (p.osm_value || '');
    if (type === 'yes' || type === 'administrative') type = p.type === 'house' ? 'address' : (p.osm_key || '');
    type = type.replace(/_/g, ' ');
    return {
      name: name, where: where.join(', '), type: type,
      lat: +f.geometry.coordinates[1].toFixed(4), lon: +f.geometry.coordinates[0].toFixed(4)
    };
  }

  function geocodePhoton(q) {
    var u = new URL('https://photon.komoot.io/api/');
    u.searchParams.set('q', q);
    u.searchParams.set('limit', '10');
    u.searchParams.set('lang', 'en');
    return getJson(u, 'Photon').then(function (j) {
      var seen = {}, out = [];
      (j.features || []).forEach(function (f) {
        var p = photonPlace(f);
        var k = (p.name + '|' + p.where).toLowerCase();
        if (!seen[k]) { seen[k] = true; out.push(p); }
      });
      return out.slice(0, 8);
    });
  }

  function geocode(q) {
    return geocodePhoton(q).then(function (list) {
      return list.length ? list : geocodeOpenMeteo(q);
    }, function () {
      return geocodeOpenMeteo(q);
    });
  }

  function reverseGeocode(lat, lon) {
    var u = new URL('https://photon.komoot.io/reverse');
    u.searchParams.set('lat', lat);
    u.searchParams.set('lon', lon);
    u.searchParams.set('lang', 'en');
    return fetch(u.toString()).then(function (r) { return r.ok ? r.json() : null; }).then(function (j) {
      var f = j && j.features && j.features[0];
      if (!f) return null;
      var p = f.properties || {};
      var name = p.district || p.locality || p.city || p.county || p.name || null;
      if (!name) return null;
      var where = [p.city, p.state, p.country].filter(function (x) { return x && x !== name; }).join(', ');
      return { name: name, where: where };
    }).catch(function () { return null; });
  }

  /* tz-places:start - generated by ReferenceFiles/weathermodels/build-tz-places.js from the tz database (tzdata 2026e,
     public domain); do not edit by hand. TZ_PLACES: each zone's principal place from zone.tab, to 0.01 degree, as
     "Region:Rest lat lon country[ display name]|...;..."; TZ_LINKS: old zone names that browsers may still report. */
  var TZ_PLACES = 'Africa:Abidjan 5.32 -4.03 CI|Accra 5.55 -0.22 GH|Addis_Ababa 9.03 38.7 ET|Algiers 36.78 3.05 DZ|Asmara 15.33 38.88 ER|Bamako 12.65 -8 ML|Bangui 4.37 18.58 CF|Banjul 13.47 -16.65 GM|Bissau 11.85 -15.58 GW|Blantyre -15.78 35 MW|Brazzaville -4.27 15.28 CG|Bujumbura -3.38 29.37 BI|Cairo 30.05 31.25 EG|Casablanca 33.65 -7.58 MA|Ceuta 35.88 -5.32 ES|Conakry 9.52 -13.72 GN|Dakar 14.67 -17.43 SN|Dar_es_Salaam -6.8 39.28 TZ|Djibouti 11.6 43.15 DJ|Douala 4.05 9.7 CM|El_Aaiun 27.15 -13.2 EH|Freetown 8.5 -13.25 SL|Gaborone -24.65 25.92 BW|Harare -17.83 31.05 ZW|Johannesburg -26.25 28 ZA|Juba 4.85 31.62 SS|Kampala 0.32 32.42 UG|Khartoum 15.6 32.53 SD|Kigali -1.95 30.07 RW|Kinshasa -4.3 15.3 CD|Lagos 6.45 3.4 NG|Libreville 0.38 9.45 GA|Lome 6.13 1.22 TG Lomé|Luanda -8.8 13.23 AO|Lubumbashi -11.67 27.47 CD|Lusaka -15.42 28.28 ZM|Malabo 3.75 8.78 GQ|Maputo -25.97 32.58 MZ|Maseru -29.47 27.5 LS|Mbabane -26.3 31.1 SZ|Mogadishu 2.07 45.37 SO|Monrovia 6.3 -10.78 LR|Nairobi -1.28 36.82 KE|Ndjamena 12.12 15.05 TD N\'Djamena|Niamey 13.52 2.12 NE|Nouakchott 18.1 -15.95 MR|Ouagadougou 12.37 -1.52 BF|Porto-Novo 6.48 2.62 BJ|Sao_Tome 0.33 6.73 ST São Tomé|Tripoli 32.9 13.18 LY|Tunis 36.8 10.18 TN|Windhoek -22.57 17.1 NA;America:Adak 51.88 -176.66 US|Anchorage 61.22 -149.9 US|Anguilla 18.2 -63.07 AI|Antigua 17.05 -61.8 AG|Araguaina -7.2 -48.2 BR Araguaína|Argentina/Buenos_Aires -34.6 -58.45 AR|Argentina/Catamarca -28.47 -65.78 AR|Argentina/Cordoba -31.4 -64.18 AR Córdoba|Argentina/Jujuy -24.18 -65.3 AR|Argentina/La_Rioja -29.43 -66.85 AR|Argentina/Mendoza -32.88 -68.82 AR|Argentina/Rio_Gallegos -51.63 -69.22 AR|Argentina/Salta -24.78 -65.42 AR|Argentina/San_Juan -31.53 -68.52 AR|Argentina/San_Luis -33.32 -66.35 AR|Argentina/Tucuman -26.82 -65.22 AR Tucumán|Argentina/Ushuaia -54.8 -68.3 AR|Aruba 12.5 -69.97 AW|Asuncion -25.27 -57.67 PY Asunción|Atikokan 48.76 -91.62 CA|Bahia -12.98 -38.52 BR Salvador|Bahia_Banderas 20.8 -105.25 MX Bahía de Banderas|Barbados 13.1 -59.62 BB|Belem -1.45 -48.48 BR Belém|Belize 17.5 -88.2 BZ|Blanc-Sablon 51.42 -57.12 CA|Boa_Vista 2.82 -60.67 BR|Bogota 4.6 -74.08 CO Bogotá|Boise 43.61 -116.2 US|Cambridge_Bay 69.11 -105.05 CA|Campo_Grande -20.45 -54.62 BR|Cancun 21.08 -86.77 MX Cancún|Caracas 10.5 -66.93 VE|Cayenne 4.93 -52.33 GF|Cayman 19.3 -81.38 KY|Chicago 41.85 -87.65 US|Chihuahua 28.63 -106.08 MX|Ciudad_Juarez 31.73 -106.48 MX Ciudad Juárez|Costa_Rica 9.93 -84.08 CR San José|Coyhaique -45.57 -72.07 CL|Creston 49.1 -116.52 CA|Cuiaba -15.58 -56.08 BR Cuiabá|Curacao 12.18 -69 CW Curaçao|Danmarkshavn 76.77 -18.67 GL|Dawson 64.07 -139.42 CA|Dawson_Creek 55.77 -120.23 CA|Denver 39.74 -104.98 US|Detroit 42.33 -83.05 US|Dominica 15.3 -61.4 DM|Edmonton 53.55 -113.47 CA|Eirunepe -6.67 -69.87 BR|El_Salvador 13.7 -89.2 SV San Salvador|Fort_Nelson 58.8 -122.7 CA|Fortaleza -3.72 -38.5 BR|Glace_Bay 46.2 -59.95 CA|Goose_Bay 53.33 -60.42 CA|Grand_Turk 21.47 -71.13 TC|Grenada 12.05 -61.75 GD|Guadeloupe 16.23 -61.53 GP|Guatemala 14.63 -90.52 GT Guatemala City|Guayaquil -2.17 -79.83 EC|Guyana 6.8 -58.17 GY|Halifax 44.65 -63.6 CA|Havana 23.13 -82.37 CU|Hermosillo 29.07 -110.97 MX|Indiana/Indianapolis 39.77 -86.16 US|Indiana/Knox 41.3 -86.63 US|Indiana/Marengo 38.38 -86.34 US|Indiana/Petersburg 38.49 -87.28 US|Indiana/Tell_City 37.95 -86.76 US|Indiana/Vevay 38.75 -85.07 US|Indiana/Vincennes 38.68 -87.53 US|Indiana/Winamac 41.05 -86.6 US|Inuvik 68.35 -133.72 CA|Iqaluit 63.73 -68.47 CA|Jamaica 17.97 -76.79 JM Kingston|Juneau 58.3 -134.42 US|Kentucky/Louisville 38.25 -85.76 US|Kentucky/Monticello 36.83 -84.85 US|Kralendijk 12.15 -68.28 BQ|La_Paz -16.5 -68.15 BO|Lima -12.05 -77.05 PE|Los_Angeles 34.05 -118.24 US|Lower_Princes 18.05 -63.05 SX|Maceio -9.67 -35.72 BR Maceió|Managua 12.15 -86.28 NI|Manaus -3.13 -60.02 BR|Marigot 18.07 -63.08 MF|Martinique 14.6 -61.08 MQ|Matamoros 25.83 -97.5 MX|Mazatlan 23.22 -106.42 MX|Menominee 45.11 -87.61 US|Merida 20.97 -89.62 MX Mérida|Metlakatla 55.13 -131.58 US|Mexico_City 19.4 -99.15 MX|Miquelon 47.05 -56.33 PM|Moncton 46.1 -64.78 CA|Monterrey 25.67 -100.32 MX|Montevideo -34.91 -56.21 UY|Montserrat 16.72 -62.22 MS|Nassau 25.08 -77.35 BS|New_York 40.71 -74.01 US|Nome 64.5 -165.41 US|Noronha -3.85 -32.42 BR|North_Dakota/Beulah 47.26 -101.78 US|North_Dakota/Center 47.12 -101.3 US|North_Dakota/New_Salem 46.84 -101.41 US|Nuuk 64.18 -51.73 GL|Ojinaga 29.57 -104.42 MX|Panama 8.97 -79.53 PA Panama City|Paramaribo 5.83 -55.17 SR|Phoenix 33.45 -112.07 US|Port-au-Prince 18.53 -72.33 HT|Port_of_Spain 10.65 -61.52 TT|Porto_Velho -8.77 -63.9 BR|Puerto_Rico 18.47 -66.11 PR San Juan|Punta_Arenas -53.15 -70.92 CL|Rankin_Inlet 62.82 -92.08 CA|Recife -8.05 -34.9 BR|Regina 50.4 -104.65 CA|Resolute 74.7 -94.83 CA|Rio_Branco -9.97 -67.8 BR|Santarem -2.43 -54.87 BR Santarém|Santiago -33.45 -70.67 CL|Santo_Domingo 18.47 -69.9 DO|Sao_Paulo -23.53 -46.62 BR São Paulo|Scoresbysund 70.48 -21.97 GL|Sitka 57.18 -135.3 US|St_Barthelemy 17.88 -62.85 BL St. Barthélemy|St_Johns 47.57 -52.72 CA St. John\'s|St_Kitts 17.3 -62.72 KN|St_Lucia 14.02 -61 LC|St_Thomas 18.35 -64.93 VI|St_Vincent 13.15 -61.23 VC|Swift_Current 50.28 -107.83 CA|Tegucigalpa 14.1 -87.22 HN|Thule 76.57 -68.78 GL|Tijuana 32.53 -117.02 MX|Toronto 43.65 -79.38 CA|Tortola 18.45 -64.62 VG|Vancouver 49.27 -123.12 CA|Whitehorse 60.72 -135.05 CA|Winnipeg 49.88 -97.15 CA|Yakutat 59.55 -139.73 US;Antarctica:Casey -66.28 110.52 AQ|Davis -68.58 77.97 AQ|DumontDUrville -66.67 140.02 AQ|Macquarie -54.5 158.95 AU|Mawson -67.6 62.88 AQ|McMurdo -77.83 166.6 AQ|Palmer -64.8 -64.1 AQ|Rothera -67.57 -68.13 AQ|Syowa -69.01 39.59 AQ|Troll -72.01 2.53 AQ|Vostok -78.4 106.9 AQ;Arctic:Longyearbyen 78 16 SJ;Asia:Aden 12.75 45.2 YE|Almaty 43.25 76.95 KZ|Amman 31.95 35.93 JO|Anadyr 64.75 177.48 RU|Aqtau 44.52 50.27 KZ|Aqtobe 50.28 57.17 KZ|Ashgabat 37.95 58.38 TM|Atyrau 47.12 51.93 KZ|Baghdad 33.35 44.42 IQ|Bahrain 26.38 50.58 BH Manama|Baku 40.38 49.85 AZ|Bangkok 13.75 100.52 TH|Barnaul 53.37 83.75 RU|Beirut 33.88 35.5 LB|Bishkek 42.9 74.6 KG|Brunei 4.93 114.92 BN|Chita 52.05 113.47 RU|Colombo 6.93 79.85 LK|Damascus 33.5 36.3 SY|Dhaka 23.72 90.42 BD|Dili -8.55 125.58 TL|Dubai 25.3 55.3 AE|Dushanbe 38.58 68.8 TJ|Famagusta 35.12 33.95 CY|Gaza 31.5 34.47 PS|Hebron 31.53 35.09 PS|Ho_Chi_Minh 10.75 106.67 VN Ho Chi Minh City|Hong_Kong 22.28 114.15 HK|Hovd 48.02 91.65 MN|Irkutsk 52.27 104.33 RU|Jakarta -6.17 106.8 ID|Jayapura -2.53 140.7 ID|Jerusalem 31.78 35.22 IL|Kabul 34.52 69.2 AF|Kamchatka 53.02 158.65 RU|Karachi 24.87 67.05 PK|Kathmandu 27.72 85.32 NP|Khandyga 62.66 135.55 RU|Kolkata 22.53 88.37 IN|Krasnoyarsk 56.02 92.83 RU|Kuala_Lumpur 3.17 101.7 MY|Kuching 1.55 110.33 MY|Kuwait 29.33 47.98 KW Kuwait City|Macau 22.2 113.54 MO|Magadan 59.57 150.8 RU|Makassar -5.12 119.4 ID|Manila 14.59 120.97 PH|Muscat 23.6 58.58 OM|Nicosia 35.17 33.37 CY|Novokuznetsk 53.75 87.12 RU|Novosibirsk 55.03 82.92 RU|Omsk 55 73.4 RU|Oral 51.22 51.35 KZ|Phnom_Penh 11.55 104.92 KH|Pontianak -0.03 109.33 ID|Pyongyang 39.02 125.75 KP|Qatar 25.28 51.53 QA Doha|Qostanay 53.2 63.62 KZ|Qyzylorda 44.8 65.47 KZ|Riyadh 24.63 46.72 SA|Sakhalin 46.97 142.7 RU|Samarkand 39.67 66.8 UZ|Seoul 37.55 126.97 KR|Shanghai 31.23 121.47 CN|Singapore 1.28 103.85 SG|Srednekolymsk 67.47 153.72 RU|Taipei 25.05 121.5 TW|Tashkent 41.33 69.3 UZ|Tbilisi 41.72 44.82 GE|Tehran 35.67 51.43 IR|Thimphu 27.47 89.65 BT|Tokyo 35.65 139.74 JP|Tomsk 56.5 84.97 RU|Ulaanbaatar 47.92 106.88 MN|Urumqi 43.8 87.58 CN|Ust-Nera 64.56 143.23 RU|Vientiane 17.97 102.6 LA|Vladivostok 43.17 131.93 RU|Yakutsk 62 129.67 RU|Yangon 16.78 96.17 MM|Yekaterinburg 56.85 60.6 RU|Yerevan 40.18 44.5 AM;Atlantic:Azores 37.73 -25.67 PT Ponta Delgada|Bermuda 32.28 -64.77 BM|Canary 28.1 -15.4 ES Las Palmas|Cape_Verde 14.92 -23.52 CV Praia|Faroe 62.02 -6.77 FO Tórshavn|Madeira 32.63 -16.9 PT Funchal|Reykjavik 64.15 -21.85 IS Reykjavík|South_Georgia -54.27 -36.53 GS|St_Helena -15.92 -5.7 SH|Stanley -51.7 -57.85 FK;Australia:Adelaide -34.92 138.58 AU|Brisbane -27.47 153.03 AU|Broken_Hill -31.95 141.45 AU|Darwin -12.47 130.83 AU|Eucla -31.72 128.87 AU|Hobart -42.88 147.32 AU|Lindeman -20.27 149 AU|Lord_Howe -31.55 159.08 AU|Melbourne -37.82 144.97 AU|Perth -31.95 115.85 AU|Sydney -33.87 151.22 AU;Europe:Amsterdam 52.37 4.9 NL|Andorra 42.5 1.52 AD Andorra la Vella|Astrakhan 46.35 48.05 RU|Athens 37.97 23.72 GR|Belgrade 44.83 20.5 RS|Berlin 52.5 13.37 DE|Bratislava 48.15 17.12 SK|Brussels 50.83 4.33 BE|Bucharest 44.43 26.1 RO|Budapest 47.5 19.08 HU|Busingen 47.7 8.68 DE|Chisinau 47 28.83 MD Chișinău|Copenhagen 55.67 12.58 DK|Dublin 53.33 -6.25 IE|Gibraltar 36.13 -5.35 GI|Guernsey 49.45 -2.54 GG St Peter Port|Helsinki 60.17 24.97 FI|Isle_of_Man 54.15 -4.47 IM Douglas|Istanbul 41.02 28.97 TR|Jersey 49.18 -2.11 JE St Helier|Kaliningrad 54.72 20.5 RU|Kirov 58.6 49.65 RU|Kyiv 50.43 30.52 UA|Lisbon 38.72 -9.13 PT|Ljubljana 46.05 14.52 SI|London 51.51 -0.13 GB|Luxembourg 49.6 6.15 LU|Madrid 40.4 -3.68 ES|Malta 35.9 14.52 MT Valletta|Mariehamn 60.1 19.95 AX|Minsk 53.9 27.57 BY|Monaco 43.7 7.38 MC|Moscow 55.76 37.62 RU|Oslo 59.92 10.75 NO|Paris 48.87 2.33 FR|Podgorica 42.43 19.27 ME|Prague 50.08 14.43 CZ|Riga 56.95 24.1 LV|Rome 41.9 12.48 IT|Samara 53.2 50.15 RU|San_Marino 43.92 12.47 SM|Sarajevo 43.87 18.42 BA|Saratov 51.57 46.03 RU|Simferopol 44.95 34.1 UA|Skopje 41.98 21.43 MK|Sofia 42.68 23.32 BG|Stockholm 59.33 18.05 SE|Tallinn 59.42 24.75 EE|Tirane 41.33 19.83 AL|Ulyanovsk 54.33 48.4 RU|Vaduz 47.15 9.52 LI|Vatican 41.9 12.45 VA Vatican City|Vienna 48.22 16.33 AT|Vilnius 54.68 25.32 LT|Volgograd 48.73 44.42 RU|Warsaw 52.25 21 PL|Zagreb 45.8 15.97 HR|Zurich 47.38 8.53 CH Zürich;Indian:Antananarivo -18.92 47.52 MG|Chagos -7.33 72.42 IO|Christmas -10.42 105.72 CX Christmas Island|Cocos -12.17 96.92 CC Cocos Islands|Comoro -11.68 43.27 KM|Kerguelen -49.35 70.22 TF|Mahe -4.67 55.47 SC Mahé|Maldives 4.17 73.5 MV Malé|Mauritius -20.17 57.5 MU Port Louis|Mayotte -12.78 45.23 YT|Reunion -20.87 55.47 RE Saint-Denis;Pacific:Apia -13.83 -171.73 WS|Auckland -36.87 174.77 NZ|Bougainville -6.22 155.57 PG|Chatham -43.95 -176.55 NZ|Chuuk 7.42 151.78 FM|Easter -27.15 -109.43 CL Easter Island|Efate -17.67 168.42 VU|Fakaofo -9.37 -171.23 TK|Fiji -18.13 178.42 FJ Suva|Funafuti -8.52 179.22 TV|Galapagos -0.9 -89.6 EC Galápagos|Gambier -23.13 -134.95 PF|Guadalcanal -9.53 160.2 SB|Guam 13.47 144.75 GU|Honolulu 21.31 -157.86 US|Kanton -2.78 -171.72 KI|Kiritimati 1.87 -157.33 KI|Kosrae 5.32 162.98 FM|Kwajalein 9.08 167.33 MH|Majuro 7.15 171.2 MH|Marquesas -9 -139.5 PF|Midway 28.22 -177.37 UM|Nauru -0.52 166.92 NR|Niue -19.02 -169.92 NU|Norfolk -29.05 167.97 NF|Noumea -22.27 166.45 NC Nouméa|Pago_Pago -14.27 -170.7 AS|Palau 7.33 134.48 PW|Pitcairn -25.07 -130.08 PN|Pohnpei 6.97 158.22 FM|Port_Moresby -9.5 147.17 PG|Rarotonga -21.23 -159.77 CK|Saipan 15.2 145.75 MP|Tahiti -17.53 -149.57 PF Papeete|Tarawa 1.42 173 KI|Tongatapu -21.13 -175.2 TO Nuku\'alofa|Wake 19.28 166.62 UM|Wallis -13.3 -176.17 WF';
  var TZ_LINKS = 'Africa/Asmera=Africa/Asmara|Africa/Timbuktu=Africa/Bamako|America/Argentina/ComodRivadavia=America/Argentina/Catamarca|America/Atka=America/Adak|America/Buenos_Aires=America/Argentina/Buenos_Aires|America/Catamarca=America/Argentina/Catamarca|America/Coral_Harbour=America/Atikokan|America/Cordoba=America/Argentina/Cordoba|America/Ensenada=America/Tijuana|America/Fort_Wayne=America/Indiana/Indianapolis|America/Godthab=America/Nuuk|America/Indianapolis=America/Indiana/Indianapolis|America/Jujuy=America/Argentina/Jujuy|America/Knox_IN=America/Indiana/Knox|America/Louisville=America/Kentucky/Louisville|America/Mendoza=America/Argentina/Mendoza|America/Montreal=America/Toronto|America/Nipigon=America/Toronto|America/Pangnirtung=America/Iqaluit|America/Porto_Acre=America/Rio_Branco|America/Rainy_River=America/Winnipeg|America/Rosario=America/Argentina/Cordoba|America/Santa_Isabel=America/Tijuana|America/Shiprock=America/Denver|America/Thunder_Bay=America/Toronto|America/Virgin=America/Puerto_Rico|America/Yellowknife=America/Edmonton|Antarctica/South_Pole=Antarctica/McMurdo|Asia/Ashkhabad=Asia/Ashgabat|Asia/Calcutta=Asia/Kolkata|Asia/Choibalsan=Asia/Ulaanbaatar|Asia/Chongqing=Asia/Shanghai|Asia/Chungking=Asia/Shanghai|Asia/Dacca=Asia/Dhaka|Asia/Harbin=Asia/Shanghai|Asia/Istanbul=Europe/Istanbul|Asia/Kashgar=Asia/Urumqi|Asia/Katmandu=Asia/Kathmandu|Asia/Macao=Asia/Macau|Asia/Rangoon=Asia/Yangon|Asia/Saigon=Asia/Ho_Chi_Minh|Asia/Tel_Aviv=Asia/Jerusalem|Asia/Thimbu=Asia/Thimphu|Asia/Ujung_Pandang=Asia/Makassar|Asia/Ulan_Bator=Asia/Ulaanbaatar|Atlantic/Faeroe=Atlantic/Faroe|Atlantic/Jan_Mayen=Arctic/Longyearbyen|Australia/ACT=Australia/Sydney|Australia/Canberra=Australia/Sydney|Australia/Currie=Australia/Hobart|Australia/LHI=Australia/Lord_Howe|Australia/NSW=Australia/Sydney|Australia/North=Australia/Darwin|Australia/Queensland=Australia/Brisbane|Australia/South=Australia/Adelaide|Australia/Tasmania=Australia/Hobart|Australia/Victoria=Australia/Melbourne|Australia/West=Australia/Perth|Australia/Yancowinna=Australia/Broken_Hill|Brazil/Acre=America/Rio_Branco|Brazil/DeNoronha=America/Noronha|Brazil/East=America/Sao_Paulo|Brazil/West=America/Manaus|CET=Europe/Brussels|Canada/Atlantic=America/Halifax|Canada/Central=America/Winnipeg|Canada/Eastern=America/Toronto|Canada/Mountain=America/Edmonton|Canada/Newfoundland=America/St_Johns|Canada/Pacific=America/Vancouver|Canada/Saskatchewan=America/Regina|Canada/Yukon=America/Whitehorse|Chile/Continental=America/Santiago|Chile/EasterIsland=Pacific/Easter|Cuba=America/Havana|EET=Europe/Athens|EST=America/Panama|Egypt=Africa/Cairo|Eire=Europe/Dublin|Europe/Belfast=Europe/London|Europe/Kiev=Europe/Kyiv|Europe/Nicosia=Asia/Nicosia|Europe/Tiraspol=Europe/Chisinau|Europe/Uzhgorod=Europe/Kyiv|Europe/Zaporozhye=Europe/Kyiv|GB-Eire=Europe/London|GB=Europe/London|HST=Pacific/Honolulu|Hongkong=Asia/Hong_Kong|Iceland=Atlantic/Reykjavik|Iran=Asia/Tehran|Israel=Asia/Jerusalem|Jamaica=America/Jamaica|Japan=Asia/Tokyo|Kwajalein=Pacific/Kwajalein|Libya=Africa/Tripoli|MET=Europe/Brussels|MST=America/Phoenix|Mexico/BajaNorte=America/Tijuana|Mexico/BajaSur=America/Mazatlan|Mexico/General=America/Mexico_City|NZ-CHAT=Pacific/Chatham|NZ=Pacific/Auckland|Navajo=America/Denver|PRC=Asia/Shanghai|Pacific/Enderbury=Pacific/Kanton|Pacific/Johnston=Pacific/Honolulu|Pacific/Ponape=Pacific/Pohnpei|Pacific/Samoa=Pacific/Pago_Pago|Pacific/Truk=Pacific/Chuuk|Pacific/Yap=Pacific/Chuuk|Poland=Europe/Warsaw|Portugal=Europe/Lisbon|ROC=Asia/Taipei|ROK=Asia/Seoul|Singapore=Asia/Singapore|Turkey=Europe/Istanbul|US/Alaska=America/Anchorage|US/Aleutian=America/Adak|US/Arizona=America/Phoenix|US/Central=America/Chicago|US/East-Indiana=America/Indiana/Indianapolis|US/Eastern=America/New_York|US/Hawaii=Pacific/Honolulu|US/Indiana-Starke=America/Indiana/Knox|US/Michigan=America/Detroit|US/Mountain=America/Denver|US/Pacific=America/Los_Angeles|US/Samoa=Pacific/Pago_Pago|W-SU=Europe/Moscow|WET=Europe/Lisbon';
  /* tz-places:end */

  // First visit, no permission prompt: start at the principal place of the browser's IANA zone, looked up in
  // the table above, so nothing is sent anywhere to choose it (until 2026-12-14 the zone's city name went to
  // Open-Meteo's geocoder). Shown, not remembered: the place is temp (tmp=1 in the address) and joins the
  // recent places only once the visitor picks one. A zone with no place (UTC, Etc/GMT+5) starts at DEFAULT_PLACE.
  function tzPlace(zone) {
    var links = {}, places = {};
    TZ_LINKS.split('|').forEach(function (s) { var kv = s.split('='); links[kv[0]] = kv[1]; });
    TZ_PLACES.split(';').forEach(function (g) {
      var i = g.indexOf(':'), region = g.slice(0, i);
      g.slice(i + 1).split('|').forEach(function (e) { var f = e.split(' '); places[region + '/' + f[0]] = f; });
    });
    var f = places[links[zone] || zone];
    if (!f) return null;
    var name = f.slice(4).join(' ') || f[0].split('/').pop().replace(/_/g, ' '), where = '';
    try { where = new Intl.DisplayNames(['en'], { type: 'region' }).of(f[3]) || ''; } catch (e) { where = ''; }
    return { name: name, where: where === name || where === f[3] ? '' : where, lat: +f[1], lon: +f[2] };
  }
  function guessPlace() {
    var zone = '', p = null;
    try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { zone = ''; }
    try { p = tzPlace(zone); } catch (e) { p = null; }
    p = p || DEFAULT_PLACE;
    return { name: p.name, where: p.where, lat: p.lat, lon: p.lon, temp: true };
  }

  /* ---------------- normalise ----------------
   * data.days[i] = { date, vals: {dailyVar: {modelId: v}}, api: {dailyVar: {modelId: v}} (FROM_HOURS only),
   *                  hours: [{time, night, vals: {hourlyVar: {modelId: v}}}], prev: {colKey: {lag: {modelId: dayValue}}} }
   */
  function normaliseDaily(j) {
    var d = j.daily;
    var days = d.time.map(function (date) {
      var day = { date: date, vals: {}, api: {}, hours: [], prev: {} };
      DAILY_VARS.forEach(function (v) { day.vals[v] = {}; if (FROM_HOURS[v]) day.api[v] = {}; });
      return day;
    });
    // the FROM_HOURS totals wait in `api` (empty cells until attachHourly fills them; a fallback if it fails)
    DAILY_VARS.forEach(function (v) {
      MODELS.forEach(function (m) {
        var arr = d[v + '_' + m.id] || [];
        days.forEach(function (day, i) { if (arr[i] != null) (FROM_HOURS[v] ? day.api : day.vals)[v][m.id] = clean(arr[i], v); });
      });
    });
    var horizon = {};
    MODELS.forEach(function (m) {
      horizon[m.id] = days.filter(function (day) { return m.id in day.vals.temperature_2m_max; }).length;
    });
    return { tz: j.timezone, tzAbbr: j.timezone_abbreviation, offset: j.utc_offset_seconds, elevation: j.elevation, days: days, horizon: horizon };
  }

  function attachHourly(j) {
    var h = j.hourly, byDate = {};
    state.data.days.forEach(function (day) { byDate[day.date] = day; day.hours = []; });
    var dayKeys = MODELS.map(function (m) { return 'is_day_' + m.id; }).filter(function (k) { return h[k]; });
    h.time.forEach(function (t, i) {
      var day = byDate[t.slice(0, 10)];
      if (!day) return;
      var hour = { time: t, night: false, vals: {} };
      for (var k = 0; k < dayKeys.length; k++) {
        var v = h[dayKeys[k]][i];
        if (v != null) { hour.night = v === 0; break; }
      }
      HOURLY_VARS.forEach(function (v) {
        hour.vals[v] = {};
        MODELS.forEach(function (m) {
          var x = (h[v + '_' + m.id] || [])[i];
          if (x != null && !(OMIT[v] && OMIT[v][m.id])) hour.vals[v][m.id] = clean(x, v);
        });
      });
      day.hours.push(hour);
    });
    // each model's day totals from the same hours the rows show; a model missing any hour of the day
    // gets no total rather than a short one
    state.data.days.forEach(function (day) {
      Object.keys(FROM_HOURS).forEach(function (v) {
        var f = FROM_HOURS[v];
        day.vals[v] = {};
        if (!day.hours.length) return;
        MODELS.forEach(function (m) {
          var total = f.min ? Infinity : 0;
          for (var i = 0; i < day.hours.length; i++) {
            var x = day.hours[i].vals[f.from][m.id];
            if (x === undefined) return;
            total = f.min ? Math.min(total, x) : total + (f.count ? (x > 0 ? 1 : 0) : x);
          }
          if (f.mean) total /= day.hours.length;
          day.vals[v][m.id] = Math.round(total * 1e6) / 1e6;   // drop float noise from the additions
        });
      });
    });
  }

  // hourly request failed: show Open-Meteo's own daily totals rather than dashes (there are no hour rows to clash with)
  function dailyTotalsFallback() {
    state.data.days.forEach(function (day) {
      Object.keys(FROM_HOURS).forEach(function (v) { day.vals[v] = day.api[v]; });
    });
  }

  /* Rain odds from the ensemble answer: day.vals.rain_odds[modelId] = {p: [under 1, 1-5, over 5], n: runs}.
   * Each run's day total is added up from its own 24 local hours, as the Rain column's are (see FROM_HOURS):
   * Open-Meteo's daily total for the 3- and 6-hourly ensembles (ECMWF IFS and AIFS, GFS, GEM) covers a
   * window starting 2-5 hours before local midnight (checked at London, 2026-12-09), while ICON's and
   * UKMO's hourly ones agree exactly. A run missing any hour of the day is left out of that day, and a
   * model with fewer than 5 complete runs gets no odds for it. The control run counts as one of the runs. */
  function attachEns(j) {
    var h = j.hourly, at = {}, runs = {};
    h.time.forEach(function (t, i) { at[t] = Object.prototype.hasOwnProperty.call(at, t) ? null : i; });   // repeated: not trusted
    var bySuffix = {};
    Object.keys(ENSEMBLES).forEach(function (id) { bySuffix[ENSEMBLES[id].key] = id; bySuffix[ENSEMBLES[id].ask] = id; });
    Object.keys(h).forEach(function (k) {
      var m = /^precipitation(?:_member\d+)?_(.+)$/.exec(k), id = m && bySuffix[m[1]];
      if (id) (runs[id] = runs[id] || []).push(h[k]);
    });
    state.data.days.forEach(function (day) {
      var odds = day.vals.rain_odds = {};
      Object.keys(runs).forEach(function (id) {
        var count = [0, 0, 0], n = 0;
        runs[id].forEach(function (arr) {
          var total = 0;
          for (var k = 0; k < DAY_HOURS.length; k++) {
            var i = at[day.date + DAY_HOURS[k]], v = i == null ? null : arr[i];
            if (v == null) return;   // a missing hour: this run has no total for the day
            total += v < 0 ? 0 : v;
          }
          total = Math.round(total * 1e6) / 1e6;   // drop float noise, so 10 × 0.1 is 1, not 0.9999999
          count[total < ODDS_MM[0] ? 0 : total <= ODDS_MM[1] ? 1 : 2]++;
          n++;
        });
        if (n >= 5) odds[id] = { p: count.map(function (c) { return c / n; }), n: n };
      });
    });
  }

  // whole percentages that add up to 100 (largest remainder), for three chances that are shown together
  function pct100(p) {
    var raw = p.map(function (x) { return x * 100; });
    var out = raw.map(Math.floor);
    var left = 100 - out.reduce(function (a, b) { return a + b; }, 0);
    raw.map(function (x, i) { return { i: i, r: x - Math.floor(x) }; })
      .sort(function (a, b) { return b.r - a.r; })
      .slice(0, left).forEach(function (o) { out[o.i]++; });
    return out;
  }

  /* Where an earlier-run series is really the latest run. Open-Meteo's `_previous_dayN` is, for each
   * hour, the latest forecast made at least N days before that hour, so for hours more than N days
   * after the latest run it simply repeats the latest run (at New York on 2026-11-19 GFS's 3-day-old
   * values equalled its latest run from 21 Nov 19:00 to the end), and an arrow there compared a run
   * with itself. Returns the index of the hour from which model m's lag-l series equals its latest
   * run, in every RUN_ID_VARS variable, every hour to the end of the answer (h.time.length if it never
   * does). Pressure and humidity rather than the compared variables: in the latest run some variables
   * come out processed differently from the archived copy of the same run (GFS rain, wind, cloud and
   * feels-like; ICON and UKMO temperature and dew point), so they never match, while rain, snow and
   * sunshine match by chance whenever both are zero. Pressure and humidity matched for all nine models
   * at London and New York, at the same hour give or take two (checked 2026-11-19). Both are asked for
   * with every earlier-run request (fetchPrev), about 10 KB more. */
  var RUN_ID_VARS = ['pressure_msl', 'relative_humidity_2m'];
  function sameRunFrom(h, m, l) {
    var n = h.time.length, k = n;
    var now = RUN_ID_VARS.map(function (v) { return h[v + '_' + m]; });
    var then = RUN_ID_VARS.map(function (v) { return h[v + '_previous_day' + l + '_' + m]; });
    if (now.concat(then).some(function (a) { return !a; })) return n;   // cannot tell: treated as an earlier run, as before
    while (k > 0 && now.every(function (a, x) { return a[k - 1] === then[x][k - 1]; })) k--;
    return k;
  }

  // fold previous-run hours into per-day values: prev[colKey][lag][modelId], for the columns whose
  // hourly variable is in `vars` (columns fetched earlier keep theirs). A run gets a day value only
  // if it has all 24 of the day's hours (each timestamp once, each with a value), so both ends of a
  // trend cover the same hours. With 20 enough, a run reaching only part of a day was compared with
  // a full one (on 2026-11-19 UKMO's earlier runs had 00:00-19:00 of 24 Nov at New York, its latest
  // all 24), so a total, or a high or low falling in the missing hours, could move by those hours
  // alone. An earlier run (lag 1-3) also needs all 24 hours before the hour where its series turns
  // into the latest run (sameRunFrom), so a day from then on, or straddling it, gets no value for
  // that model. A day no lag has two such models for gets no trend (driftFor), and the tooltip says
  // no earlier run reaches it.
  function attachPrev(j, vars) {
    var h = j.hourly, at = {}, from = {};
    h.time.forEach(function (t, i) { at[t] = Object.prototype.hasOwnProperty.call(at, t) ? null : i; });   // repeated: not trusted
    LAGS.forEach(function (l) {
      from[l] = {};
      MODELS.forEach(function (m) { from[l][m.id] = sameRunFrom(h, m.id, l); });
    });
    state.data.days.forEach(function (day) { day.prev = day.prev || {}; });
    COLUMNS.filter(function (c) { return c.drift && vars.indexOf(c.hourly) >= 0; }).forEach(function (c) {
      var lags = [0].concat(LAGS);
      state.data.days.forEach(function (day) {
        var p = day.prev[c.key] = {};
        lags.forEach(function (l) {
          p[l] = {};
          MODELS.forEach(function (m) {
            var arr = h[c.hourly + (l ? '_previous_day' + l : '') + '_' + m.id];
            if (!arr) return;
            var sum = 0, min = Infinity, max = -Infinity, cut = l ? from[l][m.id] : Infinity;
            for (var k = 0; k < DAY_HOURS.length; k++) {
              var i = at[day.date + DAY_HOURS[k]], v = i == null || i >= cut ? null : arr[i];
              if (v == null) return;   // a missing hour, or one the latest run supplies: no value for this run on this day
              v = clean(v, c.hourly);
              sum += v;
              if (v < min) min = v;
              if (v > max) max = v;
            }
            var g = c.drift.agg;
            p[l][m.id] = g === 'max' ? max : g === 'min' ? min : g === 'mean' ? sum / DAY_HOURS.length : sum;
          });
        });
      });
    });
  }

  /* ---------------- aggregate ---------------- */

  function collect(values) {
    var per = [];
    if (values) {
      MODELS.forEach(function (m) {
        if (state.enabled[m.id] && m.id in values) per.push({ model: m, v: values[m.id] });
      });
    }
    return per;
  }

  function median(arr) {
    var s = arr.slice().sort(function (a, b) { return a - b; });
    var m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  // the "middle number": mean or median of the models, per the toolbar switch
  function avgOf(arr) {
    if (state.avg === 'median') return median(arr);
    return arr.reduce(function (a, b) { return a + b; }, 0) / arr.length;
  }

  function numStat(per) {
    var min = Infinity, max = -Infinity;
    per.forEach(function (p) {
      if (p.v < min) min = p.v;
      if (p.v > max) max = p.v;
    });
    return { min: min, max: max, mean: avgOf(per.map(function (p) { return p.v; })), spread: max - min };
  }

  function circMean(vals) {
    var sx = 0, sy = 0;
    vals.forEach(function (v) { sx += Math.cos(v * Math.PI / 180); sy += Math.sin(v * Math.PI / 180); });
    return (Math.atan2(sy, sx) * 180 / Math.PI + 360) % 360;
  }

  // wind direction: vector mean, then the most anticlockwise / clockwise model relative to it
  function dirStat(per) {
    var mean = circMean(per.map(function (p) { return p.v; }));
    var lo = 0, hi = 0;
    per.forEach(function (p) {
      var off = ((p.v - mean + 540) % 360) - 180;
      if (off < lo) lo = off;
      if (off > hi) hi = off;
    });
    return { min: (mean + lo + 360) % 360, max: (mean + hi + 360) % 360, mean: mean, spread: hi - lo };
  }

  function mode(vals) {
    var count = {}, best = null;
    vals.forEach(function (v) {
      count[v] = (count[v] || 0) + 1;
      if (best === null || count[v] > count[best] || (count[v] === count[best] && v > best)) best = v;
    });
    return { value: best, agree: count[best] };
  }

  /* Value colour for the big number: fixed, meaningful bands so red always means hot.
   * Thresholds are metric; imperial values are converted back before banding. Only temperature,
   * amounts, wind and UV get a colour - chance, cloud, humidity, pressure and sunshine stay plain. */
  function toMetric(kind, v) {
    if (!imperial()) return v;
    if (kind.cls === 'deg') return (v - 32) / 1.8;
    return v / kind.scale;   // in -> mm/cm, mph -> km/h
  }
  function band(col, v, hourly) {
    var kind = KINDS[hourly && col.hkind ? col.hkind : col.kind];
    var m = toMetric(kind, v);
    switch (col.kind) {
      case 'temp':
        return m <= 0 ? 'v-cold2' : m < 10 ? 'v-cold' : m < 20 ? '' : m < 28 ? 'v-warm' : m < 35 ? 'v-hot' : 'v-hot2';
      case 'precip':
      case 'snow':
        if (hourly) return m < 0.5 ? '' : m < 2 ? 'v-wet' : m < 5 ? 'v-wet2' : 'v-wet3';
        return m < 2 ? '' : m < 10 ? 'v-wet' : m < 25 ? 'v-wet2' : 'v-wet3';
      case 'speed':
        if (col.key === 'gust') return m < 50 ? '' : m < 90 ? 'v-breezy' : 'v-gale';
        return m < 30 ? '' : m < 50 ? 'v-breezy' : 'v-gale';
      case 'uv':
        return m < 3 ? '' : m < 6 ? 'v-uvmod' : m < 8 ? 'v-uvhigh' : m < 11 ? 'v-uvvhigh' : 'v-uvext';
      default:
        return '';
    }
  }

  function compass(deg) { return COMPASS[Math.round(deg / 22.5) % 16]; }
  function wmo(code) { return WMO[code] || ('Code ' + code); }
  // WMO code -> sprite symbol + colour class for the Sky column
  function skyIcon(code) {
    if (code <= 1) return 'sun';
    if (code === 2) return 'partly';
    if (code === 3) return 'cloud';
    if (code === 45 || code === 48) return 'fog';
    if (code >= 95) return 'storm';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if (code >= 51 && code <= 57) return 'drizzle';
    return 'rain';
  }
  function enabledCount() { return MODELS.filter(function (m) { return state.enabled[m.id]; }).length; }

  // one model's values over a block of hours -> one value, by kind
  function foldBlock(vals, kindName) {
    var agg = KINDS[kindName].agg;
    if (agg === 'sum') return vals.reduce(function (a, b) { return a + b; }, 0);
    if (agg === 'dir') return circMean(vals);
    if (agg === 'min') return Math.min.apply(null, vals);
    if (agg === 'mode') return mode(vals).value;
    return vals.reduce(function (a, b) { return a + b; }, 0) / vals.length;
  }

  // the rows shown under a day: one per hour, or one per 3-hour block (values folded per model)
  function blocksFor(day) {
    if (state.step === 1) {
      return day.hours.map(function (h) {
        return { label: h.time.slice(11, 16), start: h.time.slice(0, 13), end: h.time.slice(0, 13), night: h.night, vals: h.vals };
      });
    }
    var blocks = [];
    for (var i = 0; i < day.hours.length; i += 3) {
      var hs = day.hours.slice(i, i + 3), vals = {}, nights = 0;
      hs.forEach(function (h) { if (h.night) nights++; });
      HOURLY_VARS.forEach(function (v) {
        vals[v] = {};
        MODELS.forEach(function (m) {
          var xs = [];
          hs.forEach(function (h) { if (m.id in h.vals[v]) xs.push(h.vals[v][m.id]); });
          if (xs.length === hs.length) vals[v][m.id] = foldBlock(xs, HKIND[v]);
        });
      });
      var h0 = hs[0].time.slice(11, 13), h1 = String((+hs[hs.length - 1].time.slice(11, 13) + 1) % 24);
      blocks.push({
        label: h0 + '–' + (h1.length < 2 ? '0' + h1 : h1),
        start: hs[0].time.slice(0, 13), end: hs[hs.length - 1].time.slice(0, 13),
        night: nights * 2 > hs.length, vals: vals
      });
    }
    return blocks;
  }

  // drift of the models' mean for one day + column: oldest lag that still covers the day
  function driftFor(day, col) {
    var p = day.prev && day.prev[col.key];
    if (!p) return null;
    for (var i = LAGS.length - 1; i >= 0; i--) {
      var lag = LAGS[i], from = [], to = [];
      MODELS.forEach(function (m) {
        if (state.enabled[m.id] && m.id in p[lag] && m.id in p[0]) { from.push(p[lag][m.id]); to.push(p[0][m.id]); }
      });
      if (from.length >= 2) {
        var f = avgOf(from), t = avgOf(to);
        var thr = col.drift.thr * (imperial() ? KINDS[col.kind].scale : 1);
        return { lag: lag, from: f, to: t, delta: t - f, n: from.length, dir: t - f >= thr ? 'up' : f - t >= thr ? 'down' : '' };
      }
    }
    return null;
  }

  /* ---------------- time helpers ---------------- */

  function nowKey(tz) {
    try {
      var parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit'
      }).formatToParts(new Date());
      var p = {};
      parts.forEach(function (x) { p[x.type] = x.value; });
      if (p.hour === '24') p.hour = '00';
      return p.year + '-' + p.month + '-' + p.day + 'T' + p.hour;
    } catch (e) {
      return '';
    }
  }

  // seconds east of UTC in force in zone tz at instant ms, or null if the browser cannot say
  function zoneOffset(tz, ms) {
    try {
      var p = {};
      new Intl.DateTimeFormat('en-GB', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
      }).formatToParts(new Date(ms)).forEach(function (x) { p[x.type] = x.value; });
      return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms) / 1000);
    } catch (e) {
      return null;
    }
  }

  /* Open-Meteo gives every time at one fixed UTC offset, the place's offset now (data.offset), and
   * keeps it across a clock change: every day is 00:00-23:00 on that clock (checked 2026-11-19 - London's
   * 15 Oct sunrise came back as 06:24, the GMT time, not 07:24 BST). So when the clocks change inside the
   * forecast, the hour labels and day edges after it are an hour off local time. Returns the first day
   * whose local offset differs (at its noon), or null. */
  function clockChange() {
    var d = state.data;
    if (!d || d.offset == null || !d.tz) return null;
    for (var i = 0; i < d.days.length; i++) {
      var date = d.days[i].date;
      var off = zoneOffset(d.tz, Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), 12) - d.offset * 1000);
      if (off != null && off !== d.offset) return { date: date, hours: (off - d.offset) / 3600 };
    }
    return null;
  }

  function utcText(sec) {
    var a = Math.abs(sec), m = Math.round(a / 60) % 60;
    return 'UTC' + (sec < 0 ? '−' : '+') + Math.floor(a / 3600) + (m ? ':' + (m < 10 ? '0' : '') + m : '');
  }

  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function dayLabel(date) {
    var y = +date.slice(0, 4), m = +date.slice(5, 7) - 1, d = +date.slice(8, 10);
    var dt = new Date(Date.UTC(y, m, d));
    return { dow: DOW[dt.getUTCDay()], dt: d + ' ' + MON[m] };
  }

  /* ---------------- describe a cell (shared by tooltip and popover) ---------------- */

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function signed(kind, v, imp) {
    var s = kind.fmt(Math.abs(v), imp);
    return (v < 0 ? '−' : '+') + s + (kind.sign || '');
  }

  // -> { kind, per, n, lo, mean, hi, wide, zero, rows: [{model, text}], code?, agree?, drift? }
  function describe(col, values, hourly, day) {
    var kind = KINDS[hourly && col.hkind ? col.hkind : col.kind];
    var per = collect(values);
    var out = { kind: kind, per: per, n: per.length, N: enabledCount(), rows: [] };
    if (kind.odds) return describeOdds(col, per, out);
    if (!per.length) return out;
    var imp = imperial();

    if (kind.categorical) {
      var cs = mode(per.map(function (p) { return p.v; }));
      out.code = cs.value; out.agree = cs.agree;
      out.wide = cs.agree * 2 < per.length;
      out.rows = per.slice().sort(function (a, b) { return a.v - b.v; })
        .map(function (p) { return { model: p.model, text: wmo(p.v) }; });
      return out;
    }
    var s;
    if (kind.circular) {
      s = dirStat(per);
      out.lo = compass(s.min); out.hi = compass(s.max);
      // the arrow flies with the wind (from NE -> pointing south-west); 16 CSS rotation steps, no inline styles.
      // meanHtml is markup the cell inserts as-is; every other value (mean, lo, hi) is plain text and escaped.
      out.mean = compass(s.mean);
      out.meanHtml = '<svg class="arrow rot-' + (Math.round(((s.mean + 180) % 360) / 22.5) % 16) + '" aria-hidden="true"><use href="#i-arrow"/></svg>' +
        '<span class="sr">' + out.mean + '</span>';
      out.wide = col.wide != null && s.spread >= col.wide;
      out.meanDeg = s.mean;
      out.rows = per.slice().sort(function (a, b) {
        return (((a.v - s.mean + 540) % 360) - 180) - (((b.v - s.mean + 540) % 360) - 180);
      }).map(function (p) { return { model: p.model, text: compass(p.v) + ' ' + Math.round(p.v) + '°' }; });
    } else {
      s = numStat(per);
      out.lo = kind.fmt(s.min, imp); out.mean = kind.fmt(s.mean, imp); out.hi = kind.fmt(s.max, imp);
      out.meanRaw = s.mean;
      var thr = hourly && col.hwide != null ? col.hwide : col.wide;
      out.wide = thr != null && s.spread >= thr * (imp ? kind.scale : 1);
      out.zero = s.max === 0 && s.min === 0;
      out.rows = per.slice().sort(function (a, b) { return a.v - b.v; })
        .map(function (p) { return { model: p.model, text: kind.fmt(p.v, imp) + (kind.sign || ' ' + kind.unit(imp)) }; });
      if (!hourly && col.drift && day) out.drift = driftFor(day, col);
    }
    return out;
  }

  // Rain odds: the mean of the switched-on models' chances, each model counted once however many runs it has
  // (pooling the runs would let ECMWF's two 51-run ensembles outvote the rest). out.pct = [under 1, 1-5, over 5]
  // as whole percentages adding up to 100; wide when the models' chance of 1 mm or more differs by col.wide points.
  function describeOdds(col, per, out) {
    out.N = MODELS.filter(function (m) { return state.enabled[m.id] && ENSEMBLES[m.id]; }).length;
    if (!per.length) return out;
    var mean = [0, 1, 2].map(function (b) {
      return per.reduce(function (a, p) { return a + p.v.p[b]; }, 0) / per.length;
    });
    // each model's chances as shown in its popover row, so the range and the purple agree with those rows
    var shown = per.map(function (p) { var q = pct100(p.v.p); return { model: p.model, q: q, n: p.v.n, wet: q[1] + q[2] }; });
    var wet = shown.map(function (s) { return s.wet; });
    out.pct = pct100(mean);
    out.runs = per.reduce(function (a, p) { return a + p.v.n; }, 0);
    out.wetLo = Math.min.apply(null, wet);
    out.wetHi = Math.max.apply(null, wet);
    out.wide = per.length > 1 && out.wetHi - out.wetLo >= col.wide;
    out.rows = shown.sort(function (a, b) { return a.wet - b.wet || a.q[2] - b.q[2]; })
      .map(function (s) { return { model: s.model, text: s.q.join(' · ') + ' (' + s.n + ' runs)' }; });
    return out;
  }
  function oddsBands(imp) {
    return imp ? ['under 0.04 in', '0.04 to 0.2 in', 'over 0.2 in'] : ['under 1 mm', '1 to 5 mm', 'over 5 mm'];
  }
  function oddsText(pct, imp) {
    var b = oddsBands(imp);
    return b.map(function (name, i) { return name + ' ' + pct[i] + '%'; }).join(' · ');
  }
  // why a Rain odds cell is empty
  function oddsWhy(d) {
    if (!d.N) return 'None of the models with an ensemble (ECMWF IFS, AIFS, GFS, ICON, GEM, UKMO) is switched on';
    if (state.ensState === 'fail') return 'The ensemble forecasts did not load';
    if (state.ensState !== 'done') return 'Waiting for the ensemble forecasts';
    return 'No ensemble reaches this day';
  }

  // one decimal for the trend, so a sub-degree shift does not read as "22 -> 22 (+1)"
  function fine(kind, v, imp) {
    if (kind.cls === 'deg') return v.toFixed(1) + kind.sign;
    return kind.fmt(v, imp) + (kind.sign || '');
  }

  // Worded as a change only, never "was X, now Y". The earlier runs only exist as hourly values from
  // the previous-runs API, so both ends of the comparison are built from its hourly figures, which
  // need not match the cell: the High/Low cells come from the daily answer, and even the totals
  // (built from the forecast API's own hours since 2026-10-24, see FROM_HOURS) come from a different
  // API. Quoting the hourly-based "now" next to the cell's number read as a contradiction
  // (2026-10-06: rain "now 2.0" beside a cell showing 1.5).
  function driftText(col, dr) {
    var kind = KINDS[col.kind], imp = imperial();
    if (!dr) {
      var fail = state.prevFailed[col.hourly];
      if (fail) return 'Trend unavailable: Open-Meteo’s archive of earlier runs ' +
        (prevRefused(fail) ? 'refused the request (HTTP ' + fail.status + ').' : 'is not answering.') +
        (state.prevPending[col.hourly] ? ' Asking again…' : prevRetries(fail) ? ' The page will ask again shortly.' : ' Reload the page to try again.');
      return state.prevReady ? 'No earlier run reaches this day yet.' : '';
    }
    var what = dr.lag + ' day' + (dr.lag > 1 ? 's' : '') + ' ahead';   // a lead: made that long before the day, not that long ago
    var who = ' (' + state.avg + ' of ' + dr.n + ' models).';
    var amt = fine(kind, Math.abs(dr.delta), imp);
    if (parseFloat(amt) === 0) return 'Trend: about the same as the models forecast ' + what + who;
    var words = col.drift.words || ['warmer', 'cooler'];
    var unit = kind.sign ? '' : kind.unit(imp) === '%' ? '%' : ' ' + kind.unit(imp);
    return 'Trend: ' + amt + unit + ' ' + words[dr.delta > 0 ? 0 : 1] + ' than the models forecast ' + what + who;
  }

  function tooltip(col, d) {
    if (!d.n) return '';
    var head = d.kind.odds
      ? [oddsText(d.pct, imperial()), 'Mean of ' + d.n + ' of ' + d.N + ' ensembles, ' + d.runs + ' runs:']
      : [d.n + ' of ' + d.N + ' sources'];
    var lines = head.concat(d.rows.map(function (r) { return r.model.name + ' ' + r.text; }));
    if (d.drift !== undefined) {
      var t = driftText(col, d.drift);
      if (t) lines.push('', t);
    }
    return lines.join('\n');
  }

  /* ---------------- render: cells ---------------- */

  // `ref` = data attributes locating the cell's data for the popover
  function cell(col, values, hourly, span, ref, day) {
    var d = describe(col, values, hourly, day);
    var kind = d.kind;
    var attrs = (span > 1 ? ' colspan="' + span + '"' : '') + ref;
    if (!d.n) {
      var waiting = !hourly && !state.hourlyReady && FROM_HOURS[col.daily];   // a day total still to be added up
      var why = kind.odds ? oddsWhy(d) : waiting ? 'Waiting for the hourly data' : '';
      return '<td class="stat none ' + kind.cls + '"' + attrs + (why ? ' title="' + esc(why) + '"' : '') + '>—</td>';
    }
    attrs += ' tabindex="0" role="button" aria-haspopup="dialog"';   // keyboard: Enter/Space opens the popover
    var cls = 'stat ' + kind.cls + (d.wide ? ' wide' : '') + (d.zero ? ' zero' : '');
    var title = ' title="' + esc(tooltip(col, d)) + '"';

    if (kind.odds) {
      // three numbers over a bar of the same three shares; the bar is SVG geometry, not a style attribute (CSP)
      var p = d.pct, x1 = p[0], x2 = p[0] + p[1];
      return '<td class="' + cls + '"' + title + attrs + '>' +
        '<span class="sr">' + esc(oddsText(p, imperial())) + '</span>' +
        '<span class="ob" aria-hidden="true"><span class="ov">' + p.map(function (v, i) { return '<span class="o' + i + (v ? '' : ' z') + '">' + v + '</span>'; }).join('') + '</span>' +
        '<svg class="obar" viewBox="0 0 100 4" preserveAspectRatio="none">' +
        '<rect class="o0" x="0" width="' + x1 + '" height="4"/><rect class="o1" x="' + x1 + '" width="' + p[1] + '" height="4"/>' +
        '<rect class="o2" x="' + x2 + '" width="' + p[2] + '" height="4"/></svg></span></td>';
    }

    if (kind.categorical) {
      var ic = skyIcon(d.code);
      return '<td class="' + cls + '"' + title + attrs + '><span class="mean"><svg class="ico ' + ic + '" aria-hidden="true"><use href="#i-' + ic + '"/></svg>' +
        '<span class="txt">' + esc(wmo(d.code)) + '</span></span><span class="agree">' + d.agree + '/' + d.n + '</span></td>';
    }
    // one contributing model: show its value alone rather than a fake min/mean/max spread
    var mean = d.meanHtml != null ? d.meanHtml : esc(d.mean);
    if (d.n === 1) {
      return '<td class="' + cls + ' single"' + title + attrs + '><span class="mean ' + band(col, d.meanRaw, hourly) + '">' + mean + (kind.sign || '') + '</span></td>';
    }
    var drift = '';
    if (!hourly && col.drift) {
      var dr = d.drift;
      drift = '<span class="drift' + (dr && dr.dir ? ' ' + dr.dir : '') + '" aria-hidden="true">' +
        (dr && dr.dir ? (dr.dir === 'up' ? '▲' : '▼') : '') + '</span>';
    }
    return '<td class="' + cls + '"' + title + attrs + '>' +
      '<span class="lo">' + esc(d.lo) + '</span>' +
      '<span class="mean ' + (d.meanRaw != null ? band(col, d.meanRaw, hourly) : '') + '">' + mean + (kind.sign || '') + '</span>' +
      '<span class="hi">' + esc(d.hi) + '</span>' + drift + '</td>';
  }

  /* ---------------- render: table ---------------- */

  function renderHead() {
    var tr = $('#fcTable thead tr');
    tr.textContent = '';
    var th = document.createElement('th');
    th.className = 'when'; th.scope = 'col'; th.textContent = 'Day';
    tr.appendChild(th);
    visibleCols().forEach(function (c) {
      var kind = KINDS[c.kind];
      var t = document.createElement('th');
      t.scope = 'col';
      t.title = c.desc;
      t.dataset.c = c.key;
      t.tabIndex = 0;
      t.setAttribute('role', 'button');
      t.setAttribute('aria-haspopup', 'dialog');
      if (kind.odds) t.className = 'odds';   // its band labels sit on a second line, on phones too
      var lbl = document.createElement('span');
      lbl.className = 'lbl';
      lbl.textContent = c.label;
      t.appendChild(lbl);
      var unit = kind.unit(imperial());
      if (unit) {
        var s = document.createElement('small');
        s.textContent = unit;
        t.appendChild(document.createTextNode(' '));
        t.appendChild(s);
      }
      tr.appendChild(t);
    });
  }

  function renderTable() {
    var table = $('#fcTable');
    Array.prototype.slice.call(table.tBodies).forEach(function (b) { b.remove(); });
    table.parentNode.classList.toggle('loading', !state.data);   // reserves the height (CLS)
    if (!state.data) { furtherDay = null; renderFurther(); return; }

    var cols = visibleCols();
    var now = nowKey(state.data.tz);
    var today = now.slice(0, 10);
    var html = '', shown = 0, opened = 0, last = null;

    state.data.days.forEach(function (day, di) {
      if (!collect(day.vals.temperature_2m_max).length) return;  // beyond every enabled model
      var lbl = dayLabel(day.date);
      var rel = day.date === today ? 'Today' : (di === 1 && state.data.days[0].date === today ? 'Tomorrow' : '');
      var open = !!state.open[day.date];
      shown++; if (open) opened++;
      last = day.date;

      var wknd = lbl.dow === 'Sat' || lbl.dow === 'Sun';
      html += '<tbody class="day' + (open ? ' open' : '') + (wknd ? ' wknd' : '') + '" data-date="' + day.date + '">';
      html += '<tr class="d">' +
        '<td class="when"><button class="tog" type="button" aria-expanded="' + open + '">' +
        '<span class="chev" aria-hidden="true"></span>' +
        (rel ? '<span class="rel">' + rel + '</span> ' : '<span class="dow">' + lbl.dow + '</span> ') +
        '<span class="dt">' + lbl.dt + '</span></button></td>';
      cols.forEach(function (c) {
        html += cell(c, day.vals[c.daily], false, 1, ' data-d="' + di + '" data-c="' + c.key + '"', day);
      });
      html += '</tr>';

      if (!open) { html += '</tbody>'; return; }   // hour rows are built only for open days

      if (!day.hours.length) {
        html += '<tr class="h note"><td class="when"></td><td colspan="' + cols.length + '">' +
          (state.hourlyReady ? 'No hourly data for this day.' : 'Loading hourly detail…') + '</td></tr></tbody>';
        return;
      }
      var blocks = blocksFor(day);
      day.blocks = blocks;
      blocks.forEach(function (b, bi) {
        var cls = 'h' + (b.end < now ? ' past' : (b.start <= now && now <= b.end) ? ' now' : '') + (b.night ? ' night' : '');
        html += '<tr class="' + cls + '"><td class="when">' + b.label + '</td>';
        for (var i = 0; i < cols.length;) {
          var c = cols[i], span = 1;
          while (c.hourly && cols[i + span] && cols[i + span].hourly === c.hourly &&
                 (cols[i + span].hkind || cols[i + span].kind) === (c.hkind || c.kind)) span++;
          html += c.hourly
            ? cell(c, b.vals[c.hourly], true, span, ' data-d="' + di + '" data-h="' + bi + '" data-c="' + c.key + '"')
            : '<td class="stat blank"></td>';
          i += span;
        }
        html += '</tr>';
      });
      html += '</tbody>';
    });

    table.insertAdjacentHTML('beforeend', html);
    var btn = $('#expandAll');
    btn.textContent = shown && opened === shown ? 'Collapse all' : 'Expand all';
    btn.disabled = !shown;
    fitTable();
    furtherDay = last;
    renderFurther();
  }

  // Past the table's last day: a line under the table to the 30-day forecast, and the same link on the
  // card further down. The place rides in the link as in a shared link (the page also reads the saved
  // place, but this keeps it right with two tabs open), and tmp=1 keeps a "show, don't remember" place so.
  // Redrawn by renderTable (the last day) and renderPlace (Find me names the place after the table is up).
  // The links to the accuracy page carry the place the same way (since 2026-12-14): a temporary place, such as the
  // first visit's starting place, is not saved, so that page could not find it in the saved place.
  var furtherDay = null;

  function placeHref(page) {
    var p = state.place;
    if (!p) return page;
    var q = new URLSearchParams();
    q.set('at', p.lat.toFixed(4) + ',' + p.lon.toFixed(4));
    if (p.name) q.set('n', p.name);
    if (p.where) q.set('w', p.where);
    if (p.temp) q.set('tmp', '1');
    return page + '#' + q.toString();
  }
  function thirtyDayHref() { return placeHref('/30-day-forecast/'); }

  function renderFurther() {
    var box = $('#further'), href = thirtyDayHref(), acc = placeHref('/most-accurate-weather-forecast/');
    $('#thirtyCard').href = href;
    document.querySelectorAll('a[href^="/most-accurate-weather-forecast/"]').forEach(function (a) { a.href = acc; });
    box.textContent = '';
    box.hidden = !furtherDay;
    if (!furtherDay) return;
    var lbl = dayLabel(furtherDay), name = state.place && state.place.name;
    box.appendChild(document.createTextNode('After ' + lbl.dow + ' ' + lbl.dt + '? '));
    var a = el('a', null, 'See the 30-day forecast' +
      (!name ? '' : name === 'Your location' ? ' for your location' : ' for ' + name));
    a.href = href;
    box.appendChild(a);
  }

  // Cells don't wrap, so with many columns on the table can be wider than its card and run past the
  // card's edge (seen only where a row paints a background, such as the weekend shading). Tighter cells
  // first; if it still doesn't fit, the card scrolls sideways as on phones, and the header stops
  // pinning to the top of the screen, which a sideways-scrolling box can't do.
  function fitTable() {
    var table = $('#fcTable'), wrap = table.parentNode;
    wrap.classList.remove('tight', 'scroll');
    if (!state.data) return;
    var over = function () { return table.getBoundingClientRect().width > wrap.clientWidth + 0.5; };
    if (!over()) return;
    wrap.classList.add('tight');
    if (over()) wrap.classList.add('scroll');
  }

  /* ---------------- render: popover ---------------- */

  var pop = null, popAnchor = null;

  function closePop() {
    if (!pop) return;
    var back = popAnchor;
    var hadFocus = pop.contains(document.activeElement);   // check before hiding: hiding blurs it
    pop.hidden = true;
    popAnchor = null;
    // hand focus back to the cell or header that opened it (if it is still on the page)
    if (back && back.isConnected && hadFocus) back.focus({ preventScroll: true });
  }

  function openPop(anchor, build) {
    if (!pop) pop = $('#pop');
    if (popAnchor === anchor) { closePop(); return; }
    pop.textContent = '';
    build(pop);
    pop.hidden = false;
    popAnchor = anchor;
    var r = anchor.getBoundingClientRect();
    var w = pop.offsetWidth, vw = document.documentElement.clientWidth;
    var left = Math.max(8, Math.min(r.left + window.scrollX, window.scrollX + vw - w - 8));
    pop.style.left = left + 'px';
    pop.style.top = (r.bottom + window.scrollY + 6) + 'px';
    pop.tabIndex = -1;
    pop.focus({ preventScroll: true });
  }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function popForCell(td) {
    var col = COL[td.dataset.c];
    var day = state.data.days[+td.dataset.d];
    var hourly = 'h' in td.dataset, values, when;
    if (hourly) {
      var b = (day.blocks || blocksFor(day))[+td.dataset.h];
      if (!b) return;
      values = b.vals[col.hourly];
      when = b.label + (state.step === 3 ? ' (3-hour block)' : '');
    } else {
      values = day.vals[col.daily];
      when = dayLabel(day.date).dow + ' ' + dayLabel(day.date).dt;
    }
    var d = describe(col, values, hourly, day);
    openPop(td, function (box) {
      var kind = d.kind;
      var h = el('h4', null, (hourly && col.hourly === 'temperature_2m' ? 'Temperature' : col.label) + ' · ' + when);
      box.appendChild(h);
      if (!d.n) { box.appendChild(el('p', 'n', 'No model has a value here.')); return; }
      var sum = el('p', 'n');
      if (kind.odds) sum.textContent = oddsText(d.pct, imperial()) + '. The mean of ' + d.n + ' of ' + d.N +
        ' ensembles (' + d.runs + ' runs); each model’s own chances below, in the same order.';
      else if (kind.categorical) sum.textContent = d.agree + ' of ' + d.n + ' models say ' + wmo(d.code) + '.';
      else if (d.n === 1) sum.textContent = 'One source only, so no spread to show.';
      else if (kind.circular) sum.textContent = 'from ' + d.lo + ' to ' + d.hi + ' (circular mean ' + compass(d.meanDeg) + ') · ' + d.n + ' of ' + d.N + ' sources';
      else sum.textContent = 'min ' + d.lo + ' · ' + state.avg + ' ' + d.mean + (kind.sign || '') + ' · max ' + d.hi +
        (kind.sign ? '' : ' ' + kind.unit(imperial())) + ' · ' + d.n + ' of ' + d.N + ' sources';
      box.appendChild(sum);
      var ul = el('ul');
      d.rows.forEach(function (r) {
        var li = el('li', 'm-' + r.model.id);
        li.appendChild(el('span', 'dot'));
        var nm = el('span', 'name', r.model.name);
        nm.title = r.model.full;
        li.appendChild(nm);
        li.appendChild(el('span', 'val', r.text));
        ul.appendChild(li);
      });
      box.appendChild(ul);
      if (kind.odds) {
        box.appendChild(el('p', 'trend', 'Chance of ' + (imperial() ? '0.04 in' : '1 mm') + ' or more: ' +
          (d.n > 1 ? d.wetLo + '% to ' + d.wetHi + '% across the models' + (d.wide ? ', so they disagree.' : '.') : d.wetHi + '%.') +
          ' ARPEGE, JMA and CMA have no ensemble, so they are not counted here.'));
      }
      if (d.drift !== undefined) {
        var t = driftText(col, d.drift);
        if (t) box.appendChild(el('p', 'trend', t));
      }
    });
  }

  function popForHead(th) {
    var col = COL[th.dataset.c];
    openPop(th, function (box) {
      var unit = KINDS[col.kind].unit(imperial());
      box.appendChild(el('h4', null, col.label + (unit ? ' · ' + unit : '')));
      box.appendChild(el('p', 'n', col.desc));
      if (KINDS[col.kind].odds) {
        box.appendChild(el('p', 'trend', 'Cells read the chance of ' + oddsBands(imperial()).join(' · ') +
          ', in %, adding up to 100: always the mean of the models, whatever the mean/median switch says. Purple outer numbers mean the models disagree.'));
        return;
      }
      box.appendChild(el('p', 'trend', 'Cells read min · ' + state.avg + ' · max across the models; purple outer numbers mean they disagree. The big number is tinted by its value: blue for cold or wet, orange and red for hot, strong wind or high UV.'));
    });
  }

  /* ---------------- render: chrome ---------------- */

  function renderSources() {
    var ul = $('#sourceList');
    ul.textContent = '';
    MODELS.forEach(function (m) {
      var li = el('li', 'm-' + m.id);
      var label = el('label');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!state.enabled[m.id];
      cb.dataset.model = m.id;
      label.appendChild(cb);
      label.appendChild(el('span', 'dot'));
      label.title = m.full;
      label.appendChild(el('span', 'name', m.name));
      label.appendChild(el('span', 'org', m.org));
      if (state.data) {
        var days = state.data.horizon[m.id];
        label.appendChild(days ? el('span', 'days', days + 'd') : el('span', 'off', 'no data'));
      }
      li.appendChild(label);
      ul.appendChild(li);
    });
    $('#srcCount').textContent = enabledCount() + ' of ' + MODELS.length;
  }

  function renderColumns() {
    var ol = $('#colList');
    ol.textContent = '';
    state.cols.forEach(function (entry, idx) {
      var c = COL[entry.key];
      var li = el('li');
      li.dataset.key = c.key;
      li.draggable = true;
      var grip = el('span', 'grip', '⠇');
      grip.setAttribute('aria-hidden', 'true');
      var label = el('label');
      var cb = el('input');
      cb.type = 'checkbox'; cb.checked = entry.on; cb.dataset.col = c.key;
      label.appendChild(cb);
      label.appendChild(el('span', 'name', c.label));
      label.appendChild(el('span', 'unit', KINDS[c.kind].unit(imperial())));
      label.appendChild(el('span', 'desc', c.desc));
      var up = el('button', 'mv', '▲');
      up.type = 'button'; up.dataset.move = '-1'; up.title = 'Move up'; up.disabled = idx === 0;
      var down = el('button', 'mv', '▼');
      down.type = 'button'; down.dataset.move = '1'; down.title = 'Move down'; down.disabled = idx === state.cols.length - 1;
      li.appendChild(grip); li.appendChild(label); li.appendChild(up); li.appendChild(down);
      ol.appendChild(li);
    });
    $('#colCount').textContent = visibleCols().length + ' of ' + COLUMNS.length;
  }

  function renderSeg(sel, attr, value) {
    Array.prototype.forEach.call(document.querySelectorAll(sel + ' button'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset[attr] === String(value)));
    });
  }

  // tooltip on the word "disagree" in the tagline: the per-column thresholds behind the purple
  function renderDisagree() {
    var el = $('#disagree');
    if (!el) return;
    var imp = imperial(), parts = [];
    COLUMNS.forEach(function (c) {
      if (c.wide == null || c.kind === 'code') return;
      var kind = KINDS[c.kind];
      var thr = c.wide;
      if (kind.circular) { parts.push(c.label + ' 90°'); return; }
      if (kind.odds) { parts.push(c.label + ' ' + thr + ' points of the chance of ' + (imp ? '0.04 in' : '1 mm') + ' or more'); return; }
      if (imp) thr = thr * kind.scale;
      var unit = kind.unit(imp);
      var num = kind.fmt(thr, imp).replace(/\.0+$/, '');   // "5.0" -> "5"
      var txt = kind.cls === 'sun' ? (c.wide / 3600) + ' h'
        : kind.sign ? num + kind.sign
        : unit === 'index' ? num
        : num + (unit === '%' ? ' points' : ' ' + unit);
      parts.push(c.label + ' ' + txt);
    });
    el.title = 'The outer numbers turn purple when the lowest and highest model differ by at least: ' +
      parts.join(', ') + '. Sky turns purple when fewer than half the models give the same summary. ' +
      'Click a column header for its own note.';
  }

  function renderAvg() {
    renderSeg('#avg', 'avg', state.avg);
    var k = $('.k.mean');
    if (k) k.textContent = state.avg;
  }

  /* ---------------- theme ----------------
   * Colour mode: the page background follows the current hour's sky at the chosen place
   * (html[data-sky], html[data-night]); before the hourly data lands, today's daily code and a
   * clock heuristic stand in; before any data, the neutral default look. Dark mode: plain black.
   */
  function skyClass(code) {
    if (code == null) return '';
    if (code <= 1) return 'clear';
    if (code === 2) return 'partly';
    if (code === 3) return 'overcast';
    if (code === 45 || code === 48) return 'fog';
    if (code >= 95) return 'storm';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if (code >= 51) return 'rain';
    return '';
  }

  function currentSky() {
    if (!state.data) return null;
    var now = nowKey(state.data.tz), today = now.slice(0, 10);
    var day = null, hour = null;
    state.data.days.forEach(function (d) { if (d.date === today) day = d; });
    if (!day) day = state.data.days[0];
    if (!day) return null;
    day.hours.forEach(function (h) { if (h.time.slice(0, 13) === now) hour = h; });
    var per = collect(hour ? hour.vals.weather_code : day.vals.weather_code);
    var code = per.length ? mode(per.map(function (p) { return p.v; })).value : null;
    var night;
    if (hour) night = hour.night;
    else { var hh = +now.slice(11, 13); night = hh < 6 || hh >= 18; }
    return { sky: skyClass(code), night: night };
  }

  // Before this place's forecast has arrived: the sky last shown for it (cw-sky-v1, under 3 h
  // old), else night or day from the sun's hour at its longitude, else (no place yet) from this
  // device's clock. Same rules as theme-boot.js, which applies them before the first paint.
  function guessSky() {
    var p = state.place, now = new Date(), h;
    if (p) {
      try {
        var c = JSON.parse(localStorage.getItem('cw-sky-v1') || 'null');
        if (c && samePlace(c, p) && Date.now() - c.t < 3 * 3600e3) return { sky: c.sky, night: c.night };
      } catch (e) { /* ignore */ }
      h = (now.getUTCHours() + now.getUTCMinutes() / 60 + p.lon / 15 + 48) % 24;
    } else h = now.getHours() + now.getMinutes() / 60;
    return { sky: '', night: h < 6 || h >= 18 };
  }

  function applyTheme() {
    var root = document.documentElement;
    if (state.mode === 'dark') {
      root.setAttribute('data-mode', 'dark');
      root.removeAttribute('data-sky');
      root.removeAttribute('data-night');
    } else {
      root.removeAttribute('data-mode');
      // wait for the hourly data (the current hour's sky) rather than flicking through today's
      // daily code first; if the hourly request fails, hourlyReady is set and the daily code is used
      var s = state.hourlyReady ? currentSky() : null, real = !!s;
      if (!s) s = guessSky();   // still loading: a likely look, not the bright default (no night-time flash)
      if (s && s.sky) root.setAttribute('data-sky', s.sky); else root.removeAttribute('data-sky');
      if (s && s.night) root.setAttribute('data-night', '1'); else root.removeAttribute('data-night');
      // remembered for the next load and the accuracy page, which paint it before any data (theme-boot.js);
      // not for a temporary place (see kept)
      if (real && kept(state.place)) {
        try {
          localStorage.setItem('cw-sky-v1', JSON.stringify({ lat: state.place.lat, lon: state.place.lon, sky: s.sky || '', night: !!s.night, t: Date.now() }));
        } catch (e) { /* private mode etc. */ }
      }
    }
    var meta = $('meta[name="theme-color"]');
    if (meta) {
      var bg = getComputedStyle(root).getPropertyValue('--bg').trim();
      if (bg) meta.setAttribute('content', bg);
    }
    renderSeg('#mode', 'mode', state.mode);
  }

  function renderTabs() {
    var nav = $('#tabs');
    nav.textContent = '';
    // Only once there are two places to switch between: a single tab only repeated the heading, and on a
    // first visit it appeared a second after load and pushed the page down 38 px (layout shift 0.59 of 0.73).
    nav.hidden = state.places.length < 2;
    state.places.forEach(function (p, i) {
      var tab = el('div', 'tab' + (p === state.place ? ' on' : ''));
      var go = el('button', 'go', p.name || (p.lat.toFixed(2) + ', ' + p.lon.toFixed(2)));
      go.type = 'button';
      go.dataset.i = i;
      go.title = p.where ? p.where : '';
      if (p === state.place) go.setAttribute('aria-current', 'true');
      var x = el('button', 'x', '×');
      x.type = 'button';
      x.dataset.x = i;
      x.title = 'Remove ' + (p.name || 'this place') + ' from the list';
      x.setAttribute('aria-label', x.title);
      tab.appendChild(go); tab.appendChild(x);
      nav.appendChild(tab);
    });
  }

  function renderPlace() {
    renderTabs();
    $('#placeName').textContent = state.place.name;
    var bits = [], full = [];
    if (state.place.where) bits.push(state.place.where);
    full.push(state.place.lat.toFixed(4) + ', ' + state.place.lon.toFixed(4));
    if (state.data) {
      var cc = clockChange(), dl = cc && dayLabel(cc.date);
      bits.push(state.data.tzAbbr);
      if (cc) bits.push('times stay ' + state.data.tzAbbr + ' after the clocks change ' + dl.dow + ' ' + dl.dt);
      full.push(state.data.tz + ', every time at ' + (state.data.offset != null ? utcText(state.data.offset) : state.data.tzAbbr) +
        ', the offset in force now (Open-Meteo keeps one offset for the whole forecast, so after a clock change the times are an hour off the local clock' +
        (cc ? ': from ' + dl.dow + ' ' + dl.dt + ' local time is ' + (cc.hours > 0 ? 'ahead of' : 'behind') + ' them by ' + Math.abs(cc.hours) + ' h' : '') + ')');
      if (state.data.elevation != null) bits.push(Math.round(state.data.elevation) + ' m');
    }
    if (state.fetchedAt) {
      var t = new Date(state.fetchedAt);
      bits.push('updated ' + t.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
      full.push('forecast fetched ' + t.toLocaleString() + '; it re-fetches after an hour while open, or on return to the tab after 30 minutes');
    }
    var meta = $('#placeMeta');
    meta.textContent = bits.join(' · ');
    meta.title = full.join(' · ');
    renderFurther();
  }

  // again: a function for a "Try again" button after the message
  function setStatus(msg, err, again) {
    var e = $('#status');
    e.textContent = msg || '';
    e.className = 'status' + (err ? ' err' : '');
    if (again) {
      var b = el('button', 'ghost again', 'Try again');
      b.type = 'button';
      b.addEventListener('click', again);
      e.appendChild(document.createTextNode(' '));
      e.appendChild(b);
    }
  }

  // after a few seconds of waiting, say so (Open-Meteo occasionally takes 10 s+)
  var SLOW_MS = 4000;
  function armSlowNote(token) {
    setTimeout(function () {
      if (token !== state.token) return;
      if (state.data && state.hourlyReady && state.prevReady && state.ensState !== 'wait') return;
      var el = $('#status');
      if (el.textContent && !el.classList.contains('err') && el.textContent.indexOf('longer than usual') < 0) {
        el.textContent += ' This is taking longer than usual, please wait.';
      }
    }, SLOW_MS);
  }

  function loadingStatus() {
    if (!state.data) return;
    var waiting = [];
    if (!state.hourlyReady) waiting.push('hourly detail');
    if (!state.prevReady) waiting.push('trend');
    if (state.ensState === 'wait') waiting.push('rain odds');
    if (waiting.length) setStatus('Loading ' + waiting.slice(0, -1).join(', ') + (waiting.length > 1 ? ' and ' : '') + waiting[waiting.length - 1] + '…');
    else if (state.hourlyError) setStatus(state.hourlyError, true);
    else setStatus('');
  }

  /* ---------------- actions ---------------- */

  // Fetch the earlier runs for the arrow columns on show that are not fetched (or in flight) yet.
  // Only what is visible is asked for, so the request stays small; switching a column on calls this again.
  // A failed request is not counted as fetched: those columns' tooltips say the trend did not arrive
  // (until 2026-12-19 they said "No earlier run reaches this day yet.", as if the archive had nothing,
  // and only a reload asked again), the page asks again by itself (prevAgainLater), and switching a
  // column on asks again at once.
  function loadPrev(token) {
    var need = uniq(visibleCols().filter(function (c) { return c.drift; }).map(function (c) { return c.hourly; }))
      .filter(function (v) { return !state.prevVars[v] && !state.prevPending[v]; });
    if (!need.length) { state.prevReady = !Object.keys(state.prevPending).length; return; }
    need.forEach(function (v) { state.prevPending[v] = true; });
    state.prevReady = false;
    if (need.some(function (v) { return state.prevFailed[v]; })) renderTable();   // a column that failed now says it is asking again
    fetchPrev(state.place, need).then(function (jp) {
      if (token !== state.token) return;
      attachPrev(jp, need);
      need.forEach(function (v) { delete state.prevPending[v]; delete state.prevFailed[v]; state.prevVars[v] = true; });
      state.prevReady = !Object.keys(state.prevPending).length;
      renderTable();
      loadingStatus();
    }).catch(function (e) {
      if (token !== state.token) return;
      need.forEach(function (v) { delete state.prevPending[v]; state.prevFailed[v] = e || {}; });
      state.prevReady = !Object.keys(state.prevPending).length;
      renderTable();   // no arrows for these columns yet, and their tooltips say why
      loadingStatus();
      if (prevRetries(e || {})) prevAgainLater(token);
    });
  }

  // The earlier runs did not arrive. Unless Open-Meteo refused the request (a 400 will not mend; a 429
  // rate limit waits for a reload), ask again after AGAIN_MS, at most PREV_AGAIN_MAX times per place,
  // and only while the tab is on show (one that comes due while it is hidden runs when it is shown).
  var PREV_AGAIN_MAX = 5, prevTimer = null;
  function prevRefused(e) { return e.status >= 400 && e.status < 500; }
  function prevRetries(e) { return !prevRefused(e) && state.prevAgain < PREV_AGAIN_MAX; }
  function prevAgainLater(token) {
    if (prevTimer) return;   // one re-try covers every column waiting for one
    prevTimer = setTimeout(function () {
      prevTimer = null;
      if (token !== state.token) return;   // a new place, or loaded again, meanwhile
      if (document.hidden) { state.prevDue = true; return; }
      state.prevAgain++;
      loadPrev(token);
    }, AGAIN_MS);
  }

  // The ensemble runs behind Rain odds: asked for once per place, and only while that column is on show
  // (about 15 KB compressed). If they fail, the column says so in its cells' titles; nothing else waits on them.
  function loadEns(token) {
    if (state.ensState || !visibleCols().some(function (c) { return c.ens; })) return;
    state.ensState = 'wait';
    fetchEns(state.place).then(function (je) {
      if (token !== state.token) return;
      attachEns(je);
      state.ensState = 'done';
      renderTable();
      loadingStatus();
    }).catch(function () {
      if (token !== state.token) return;
      state.ensState = 'fail';
      renderTable();
      loadingStatus();
    });
  }

  // The forecast did not arrive. If Open-Meteo is in trouble (not answering, or a server error),
  // rather than refusing the request, the page asks again by itself every AGAIN_MS while the tab is
  // on show, AGAIN_MAX times at most; the button asks at once.
  var AGAIN_MS = 30000, AGAIN_MAX = 10;
  function loadFailed(token, e) {
    var auto = !!e.again && navigator.onLine !== false && state.again < AGAIN_MAX;
    var why = navigator.onLine === false ? 'this device is offline.'
      : e.again && !e.status ? 'Open-Meteo, which supplies it, is not answering.' : e.message + '.';
    setStatus('Could not load the forecast: ' + why + (auto ? ' Trying again every ' + AGAIN_MS / 1000 + ' seconds.' : ''), true, function () { refresh(); });
    if (!auto) return;
    setTimeout(function () {
      if (token !== state.token) return;   // a new place, or loaded by hand, meanwhile
      if (document.hidden) { state.againDue = true; return; }
      state.again++;
      refresh(true);
    }, AGAIN_MS);
  }

  // auto: one of loadFailed()'s own re-tries, which count towards AGAIN_MAX
  function refresh(auto) {
    var token = ++state.token;
    var place = state.place;
    if (!auto) state.again = 0;
    state.againDue = false;
    closePop();
    setStatus('Fetching ' + MODELS.length + ' models…');
    armSlowNote(token);
    renderPlace();
    state.data = null;
    state.hourlyReady = state.prevReady = false;
    state.prevVars = {};
    state.prevPending = {};
    state.prevFailed = {};
    state.prevAgain = 0;
    state.prevDue = false;
    clearTimeout(prevTimer);
    prevTimer = null;
    state.ensState = '';
    state.hourlyError = null;
    renderTable();
    applyTheme();   // back to the neutral look while the new place loads

    fetchDaily(place).then(function (j) {
      if (token !== state.token) return;
      state.data = normaliseDaily(j);
      state.fetchedAt = Date.now();
      state.again = 0;
      state.nowShown = nowKey(state.data.tz);
      renderPlace();
      renderSources();
      renderHead();
      renderTable();
      applyTheme();   // today's sky, day/night from the clock
      loadingStatus();
      armSlowNote(token);   // the hourly and trend requests can be slow too

      fetchHourly(place).then(function (jh) {
        if (token !== state.token) return;
        attachHourly(jh);
        state.hourlyReady = true;
        renderTable();
        applyTheme();   // refine to the current hour's sky and real day/night
        loadingStatus();
      }).catch(function (e) {
        if (token !== state.token) return;
        state.hourlyReady = true;
        state.hourlyError = 'Hourly detail unavailable: ' + e.message;
        dailyTotalsFallback();
        renderTable();
        applyTheme();   // fall back to today's daily sky
        loadingStatus();
      });

      loadPrev(token);
      loadEns(token);
      loadingStatus();
    }).catch(function (e) {
      if (token !== state.token) return;
      loadFailed(token, e);
    });
  }

  // make `p` the active place (adding it to the tabs if new) and load its forecast
  function setPlace(p) {
    state.place = rememberPlace(p);
    state.savedPlace = state.place;
    state.open = {};
    save();
    refresh();
    return state.place;
  }

  function applyColumns() {
    save();
    renderColumns();
    renderHead();
    if (state.data) { loadPrev(state.token); loadEns(state.token); loadingStatus(); }   // a newly shown arrow or Rain odds column needs its runs
    renderTable();
  }

  function moveCol(key, delta) {
    var i = state.cols.findIndex(function (c) { return c.key === key; });
    var j = i + delta;
    if (i < 0 || j < 0 || j >= state.cols.length) return;
    var tmp = state.cols[i]; state.cols[i] = state.cols[j]; state.cols[j] = tmp;
    applyColumns();
  }

  function toggleDay(body, open) {
    var date = body.dataset.date;
    state.open[date] = open;
    renderTable();   // hour rows are built lazily, so re-render rather than toggle a class
  }

  function showResults(list) {
    var ul = $('#locResults');
    ul.textContent = '';
    if (!list.length) ul.appendChild(el('li', 'empty', 'No places found'));
    list.forEach(function (p) {
      var li = el('li');
      var b = el('button', null, p.name);
      b.type = 'button';
      if (p.type) b.appendChild(el('span', 'type', p.type));
      b.appendChild(el('span', 'where', (p.where ? p.where + ' · ' : '') + p.lat.toFixed(2) + ', ' + p.lon.toFixed(2)));
      b.addEventListener('click', function () {
        hideResults();
        $('#locInput').value = '';
        setPlace(p);
      });
      li.appendChild(b);
      ul.appendChild(li);
    });
    ul.hidden = false;
  }

  function hideResults() { $('#locResults').hidden = true; }

  // An iPhone Home Screen app follows Location Services > System Services > In-App Web Browsing
  // (not Safari Websites), and only reads it when the app starts (found on whatsacross.com
  // 2026-10-10), so say where the switch is when Find me is refused there. accuracy.js has
  // the same check - keep the two in step.
  var UA = navigator.userAgent;
  var IOS_APP = (/iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1)) &&
    (navigator.standalone === true || matchMedia('(display-mode: standalone)').matches);
  function iosAppHint() {
    return 'Location is blocked. On ' + (/iPad|Macintosh/.test(UA) ? 'iPad' : 'iPhone') +
      ', an app added to the Home Screen needs Settings › Privacy & Security › Location Services › System Services › In-App Web Browsing switched on - then close this app fully (swipe it away in the app switcher) and open it again. Search for a place in the meantime.';
  }

  function findMe() {
    var btn = $('#findMe');
    if (!navigator.geolocation) { setStatus('This browser cannot report a location.', true); return; }
    btn.disabled = true;
    setStatus('Asking the browser for your location…');
    navigator.geolocation.getCurrentPosition(function (pos) {
      btn.disabled = false;
      // Rounded to 0.01° (about 1 km) here, so the forecast, the place lookup at Photon, the recent places and a
      // copied link all get the same coarse position, never a home-sized one (2026-12-14; the models' grids are
      // 1 km and coarser). As lookupanddown.com, and scanthehorizon.app's links. Kept in step with accuracy.js
      // and long-range.js.
      var lat = +pos.coords.latitude.toFixed(2), lon = +pos.coords.longitude.toFixed(2);
      var place = setPlace({ name: 'Your location', where: '', lat: lat, lon: lon });
      reverseGeocode(lat, lon).then(function (r) {
        if (!r || state.place !== place) return;
        place.name = r.name;
        place.where = r.where;
        save();
        renderPlace();
      });
    }, function (err) {
      btn.disabled = false;
      if (IOS_APP && (err.code === 1 || err.code === 2)) { setStatus(iosAppHint(), true); return; }
      var why = err.code === 1 ? 'the browser or site policy blocked it' :
                err.code === 2 ? 'no position available' : 'it timed out';
      setStatus('Could not get your location (' + why + '). Search for a place instead.', true);
    }, { timeout: 15000, maximumAge: 600000 });
  }

  /* ---------------- drag-to-reorder (Columns panel) ---------------- */

  function wireDrag(ol) {
    ol.addEventListener('dragstart', function (ev) {
      var li = ev.target.closest('li');
      if (!li) return;
      li.classList.add('dragging');
      ev.dataTransfer.effectAllowed = 'move';
      ev.dataTransfer.setData('text/plain', li.dataset.key);
    });
    ol.addEventListener('dragover', function (ev) {
      ev.preventDefault();
      var dragging = ol.querySelector('.dragging');
      if (!dragging) return;
      var after = null, best = -Infinity;
      Array.prototype.forEach.call(ol.children, function (li) {
        if (li === dragging) return;
        var box = li.getBoundingClientRect();
        var offset = ev.clientY - (box.top + box.height / 2);
        if (offset < 0 && offset > best) { best = offset; after = li; }
      });
      if (after === null) ol.appendChild(dragging); else ol.insertBefore(dragging, after);
    });
    ol.addEventListener('drop', function (ev) { ev.preventDefault(); });
    ol.addEventListener('dragend', function () {
      var dragging = ol.querySelector('.dragging');
      if (dragging) dragging.classList.remove('dragging');
      var order = Array.prototype.map.call(ol.children, function (li) { return li.dataset.key; });
      var byKey = {};
      state.cols.forEach(function (c) { byKey[c.key] = c; });
      state.cols = order.map(function (k) { return byKey[k]; }).filter(Boolean);
      applyColumns();
    });
  }

  /* ---------------- init ---------------- */

  function init() {
    load();
    renderSeg('#units', 'units', state.units);
    renderSeg('#step', 'step', state.step);
    renderAvg();
    renderDisagree();
    applyTheme();
    renderColumns();
    renderHead();
    renderSources();

    if (!navigator.geolocation) $('#findMe').hidden = true;

    var searchSeq = 0;
    $('#locForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      var q = $('#locInput').value.trim();
      if (!q) return;
      hideResults();
      setStatus('Searching for “' + q + '”…');
      var mine = ++searchSeq;
      geocode(q).then(function (list) {
        if (mine !== searchSeq) return;   // a newer search has superseded this one
        loadingStatus();
        if (list.length === 1) { $('#locInput').value = ''; setPlace(list[0]); }
        else showResults(list);
      }).catch(function (e) { setStatus('Search failed: ' + e.message, true); });
    });
    $('#findMe').addEventListener('click', findMe);
    $('#barToggle').addEventListener('click', function () {
      var open = !$('#bar').classList.contains('open');
      $('#bar').classList.toggle('open', open);
      this.setAttribute('aria-expanded', String(open));
    });

    // recent-places tabs: click to switch, × to forget
    $('#tabs').addEventListener('click', function (ev) {
      var x = ev.target.closest('button.x');
      if (x) { forgetPlace(+x.dataset.x); return; }
      var go = ev.target.closest('button.go');
      if (!go) return;
      var p = state.places[+go.dataset.i];
      if (p && p !== state.place) setPlace(p);
    });

    document.addEventListener('click', function (ev) {
      if (!ev.target.closest('.loc')) hideResults();
      if (pop && !pop.hidden && !ev.target.closest('#pop') && !ev.target.closest('td.stat, th[data-c]')) closePop();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') { hideResults(); closeColumns(); closePop(); }
    });
    window.addEventListener('resize', function () { closePop(); fitTable(); });

    $('#units').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-units]');
      if (!b || b.dataset.units === state.units) return;
      state.units = b.dataset.units;
      save();
      renderSeg('#units', 'units', state.units);
      renderColumns();
      renderDisagree();
      refresh();
    });
    $('#step').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-step]');
      if (!b || +b.dataset.step === state.step) return;
      state.step = +b.dataset.step;
      save();
      renderSeg('#step', 'step', state.step);
      closePop();
      renderTable();
    });
    $('#avg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-avg]');
      if (!b || b.dataset.avg === state.avg) return;
      state.avg = b.dataset.avg;
      save();
      renderAvg();
      closePop();
      renderTable();
    });
    $('#mode').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-mode]');
      if (!b || b.dataset.mode === state.mode) return;
      state.mode = b.dataset.mode;
      save();
      applyTheme();
    });
    $('#expandAll').addEventListener('click', function () {
      var bodies = document.querySelectorAll('tbody.day');
      var allOpen = bodies.length && Array.prototype.every.call(bodies, function (b) { return b.classList.contains('open'); });
      Array.prototype.forEach.call(bodies, function (b) { state.open[b.dataset.date] = !allOpen; });
      closePop();
      renderTable();
    });

    $('#sourceList').addEventListener('change', function (ev) {
      var cb = ev.target;
      if (!cb.dataset.model) return;
      state.enabled[cb.dataset.model] = cb.checked;
      save();
      $('#srcCount').textContent = enabledCount() + ' of ' + MODELS.length;
      closePop();
      renderTable();
      applyTheme();   // the consensus sky may change with the model set
    });

    // collapsible Sources / Columns panels: one open at a time, both closed on load
    var panels = [
      { btn: $('#srcBtn'), panel: $('#srcPanel') },
      { btn: $('#colsBtn'), panel: $('#colsPanel') }
    ];
    function setPanel(entry, open) {
      entry.panel.hidden = !open;
      entry.btn.setAttribute('aria-expanded', String(open));
    }
    function closeColumns() { panels.forEach(function (p) { setPanel(p, false); }); }
    panels.forEach(function (entry) {
      entry.btn.addEventListener('click', function () {
        var open = entry.panel.hidden;
        panels.forEach(function (p) { setPanel(p, p === entry && open); });
      });
    });
    $('#colsReset').addEventListener('click', function () {
      state.cols = defaultCols();
      applyColumns();
    });
    $('#colList').addEventListener('change', function (ev) {
      var cb = ev.target;
      if (!cb.dataset.col) return;
      var entry = state.cols.find(function (c) { return c.key === cb.dataset.col; });
      if (entry) { entry.on = cb.checked; applyColumns(); }
    });
    $('#colList').addEventListener('click', function (ev) {
      var b = ev.target.closest('button.mv');
      if (!b) return;
      moveCol(b.closest('li').dataset.key, +b.dataset.move);
    });
    wireDrag($('#colList'));

    // table: a stat cell opens its breakdown, a header its explanation, anything else on a day row toggles it
    $('#fcTable').addEventListener('click', function (ev) {
      var td = ev.target.closest('td.stat[data-c]');
      if (td) { popForCell(td); return; }
      var th = ev.target.closest('th[data-c]');
      if (th) { popForHead(th); return; }
      var row = ev.target.closest('tr.d');
      if (!row) return;
      closePop();
      toggleDay(row.parentNode, !row.parentNode.classList.contains('open'));
    });
    $('#fcTable').addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      var el = ev.target.closest('td.stat[data-c], th[data-c]');
      if (!el) return;
      ev.preventDefault();
      if (el.tagName === 'TD') popForCell(el); else popForHead(el);
    });

    // keep an open tab honest: re-fetch stale runs, and move the 'now' highlight + sky theme each hour
    var STALE_MS = 60 * 60 * 1000, RETURN_MS = 30 * 60 * 1000;
    function maybeRefresh(limit) {
      if (document.hidden || !state.place || !state.fetchedAt) return;
      if (Date.now() - state.fetchedAt > limit) refresh();
    }
    setInterval(function () {
      maybeRefresh(STALE_MS);
      if (state.data && !document.hidden) {
        var k = nowKey(state.data.tz);
        if (k !== state.nowShown) { state.nowShown = k; closePop(); renderTable(); applyTheme(); }
      }
    }, 60 * 1000);
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      if (state.againDue) { state.again++; refresh(true); }   // a re-try that came due while the tab was hidden
      else maybeRefresh(RETURN_MS);
      if (state.prevDue && state.data) { state.prevDue = false; state.prevAgain++; loadPrev(state.token); }   // refresh() clears prevDue
    });
    // back online after a load that failed for want of a connection
    window.addEventListener('online', function () { if (state.place && !state.data && $('#status').classList.contains('err')) refresh(); });

    if (!state.place) state.place = guessPlace();   // first visit: a starting place, worked out locally and not remembered
    save(); refresh();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
