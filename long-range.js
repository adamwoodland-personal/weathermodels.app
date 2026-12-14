/* weathermodels.app — /30-day-forecast/ (prototype, 2026-11-30): what the long-range models say about a
 * place and a date, set against what is usual there, and the day they stop knowing more than that.
 * Everything runs in the browser, with keyless Open-Meteo requests:
 *   1. seasonal API, models=ecmwf_ec46: all 51 runs' daily high, low and precipitation for 46 days
 *   2. seasonal API, models=ecmwf_seasonal_ensemble_mean_seamless: EC46's weekly anomalies and odds
 *      (about 6 weeks) and SEAS5's monthly anomalies (about 6 months), each against the model's own
 *      climate (ECMWF's hindcasts), so they carry no model bias. Asked in GMT so the weeks are
 *      ECMWF's Monday-to-Sunday ones.
 *   3. archive API, ERA5 (models=era5_seamless): the usual weather, from the same weeks of 2011-2025.
 *      One small request per year covering only the days needed (the next 46 days, or a chosen date),
 *      not all 15 years: Open-Meteo weighs a request by its length, and 15 whole years cost about 120
 *      calls of the free 600 a minute per address, so four new places in a minute got 429 (tested
 *      2026-11-30). Per-year windows cost about 20. The results are kept in this browser (NORM_KEY).
 * Before the daily runs are compared with ERA5's usual range they are shifted by the model's own bias
 * at the place, separately for highs and lows: the runs' average over the 46 days, less the forecast's
 * own signal (EC46's weekly anomaly for each day's week), less ERA5's usual average for the same days.
 * One bias from the daily mean was not enough: at Singapore the model's grid has a wider day-night
 * range than ERA5's, and all 51 runs came out "warmer than usual" (tested 2026-11-30). Rain chances are
 * scaled by how often the runs rain in their later weeks (days 14 on) against ERA5's usual for those
 * days, kept between half and double.
 *
 * Shared with the other pages (copies - keep in step): the recent places in cw-v3 (accuracy.js's
 * rules, which follow app.js), the sky colour check (skyClass), getJson's deadlines, place search, and which places
 * may leave coordinates in storage (kept, forgetCaches).
 */
(function () {
  'use strict';

  var SEASONAL_API = 'https://seasonal-api.open-meteo.com/v1/seasonal';
  var ARCHIVE_API = 'https://archive-api.open-meteo.com/v1/archive';
  var NORM_FROM = 2011, NORM_TO = 2025, HALF = 7;   // usual: ERA5 days within HALF days of the date, these years
  var WET_MM = 1;        // a wet day: 1 mm or more (rain, plus snow as melted water), as on the accuracy page
  var KNOW = 0.8;        // runs' spread / usual spread at which the forecast stops knowing more than usual
  var LIKELY = 67;       // % of runs for "likely"
  var DAYS = 46, MAX_AHEAD = 365;
  // the forecast page's models, for the sky colour check only (ids as in app.js)
  var SKY_MODELS = ['ecmwf_ifs025', 'ecmwf_aifs025_single', 'gfs_seamless', 'icon_seamless', 'ukmo_seamless',
    'meteofrance_seamless', 'gem_seamless', 'jma_seamless', 'cma_grapes_global'];

  /* ---------------- dates ---------------- */

  function addDays(iso, n) { return new Date(Date.parse(iso + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10); }
  function daysBetween(a, b) { return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5); }
  // day of the year 0-364, 29 February counted as the 28th
  function doyOf(iso) {
    var m = +iso.slice(5, 7), d = +iso.slice(8, 10);
    if (m === 2 && d === 29) d = 28;
    return Math.round((Date.UTC(2001, m - 1, d) - Date.UTC(2001, 0, 1)) / 864e5);
  }
  function fmt(iso, o) { return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-GB', Object.assign({ timeZone: 'UTC' }, o)); }
  function dayName(iso, year) { return fmt(iso, { weekday: 'short', day: 'numeric', month: 'short', year: year ? 'numeric' : undefined }); }
  function shortDay(iso) { return fmt(iso, { day: 'numeric', month: 'short' }); }
  function monthName(iso) { return fmt(iso, { month: 'long', year: 'numeric' }); }
  function localToday() { var n = new Date(); return new Date(n.getTime() - n.getTimezoneOffset() * 6e4).toISOString().slice(0, 10); }

  /* ---------------- numbers ---------------- */

  function num(a, b) { return a - b; }
  function quant(s, q) {   // s sorted
    if (!s.length) return null;
    var x = (s.length - 1) * q, i = Math.floor(x), f = x - i;
    return i + 1 < s.length ? s[i] + f * (s[i + 1] - s[i]) : s[i];
  }
  function avg(a) { var s = 0; a.forEach(function (x) { s += x; }); return a.length ? s / a.length : null; }
  function r1(x) { return x == null ? null : Math.round(x * 10) / 10; }

  /* ---------------- the usual weather (ERA5) ---------------- */

  // the same calendar dates moved to another year (29 February becomes the 28th)
  function inYear(iso, y) { var md = iso.slice(5); if (md === '02-29') md = '02-28'; return y + '-' + md; }
  // One request per year NORM_FROM..NORM_TO for the dates from-HALF .. to+HALF moved to that year.
  function normUrls(p, from, to) {
    var start = addDays(from, -HALF), len = daysBetween(start, addDays(to, HALF)), out = [];
    for (var y = NORM_FROM; y <= NORM_TO; y++) {
      var s = inYear(start, y), u = new URL(ARCHIVE_API);
      u.searchParams.set('latitude', p.lat); u.searchParams.set('longitude', p.lon); u.searchParams.set('timezone', 'auto');
      u.searchParams.set('start_date', s); u.searchParams.set('end_date', addDays(s, len));
      u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min,precipitation_sum');
      u.searchParams.set('models', 'era5_seamless');
      out.push(u);
    }
    return out;
  }
  // For each day of the year from..to: the average and the 10th, 50th and 90th percentiles of the highs
  // and lows on the days within HALF days of it in every year, and the % of those days that were wet.
  // Stored as N.d[dayOfYear] = [hiAvg, hi10, hi50, hi90, loAvg, lo10, lo50, lo90, wet%].
  function addNormals(N, answers, from, to) {
    var want = {}, B = {}, k;
    for (var iso = from; iso <= to; iso = addDays(iso, 1)) { k = doyOf(iso); want[k] = true; B[k] = { hi: [], lo: [], wet: 0, rn: 0 }; }
    answers.forEach(function (j) {
      var d = j.daily;
      if (!d || !d.time) return;
      d.time.forEach(function (t, i) {
        var doy = doyOf(t), hi = d.temperature_2m_max[i], lo = d.temperature_2m_min[i], pr = d.precipitation_sum[i];
        for (var o = -HALF; o <= HALF; o++) {
          var b = B[(doy + o + 365) % 365];
          if (!b) continue;
          if (hi != null) b.hi.push(hi);
          if (lo != null) b.lo.push(lo);
          if (pr != null) { b.rn++; if (pr >= WET_MM) b.wet++; }
        }
      });
    });
    Object.keys(want).forEach(function (key) {
      var b = B[key];
      if (b.hi.length < 50 || b.lo.length < 50) return;   // not enough years answered: leave it to be asked again
      b.hi.sort(num); b.lo.sort(num);
      N.d[key] = [r1(avg(b.hi)), r1(quant(b.hi, 0.1)), r1(quant(b.hi, 0.5)), r1(quant(b.hi, 0.9)),
        r1(avg(b.lo)), r1(quant(b.lo, 0.1)), r1(quant(b.lo, 0.5)), r1(quant(b.lo, 0.9)), b.rn ? Math.round(100 * b.wet / b.rn) : null];
    });
    return N;
  }
  function hasNormals(N, from, to) {
    for (var iso = from; iso <= to; iso = addDays(iso, 1)) if (!N.d[doyOf(iso)]) return false;
    return true;
  }
  var NONE = [null, null, null, null, null, null, null, null, null];
  function usual(N, iso) {
    var v = N.d[doyOf(iso)] || NONE;
    return { hiAvg: v[0], hi10: v[1], hi50: v[2], hi90: v[3], loAvg: v[4], lo10: v[5], lo50: v[6], lo90: v[7], wet: v[8] };
  }
  var NORM_KEY = 'cw-30-norm-v1', NORM_KEEP = 6;
  function readNormCache() { try { var c = JSON.parse(localStorage.getItem(NORM_KEY) || '[]'); return Array.isArray(c) ? c : []; } catch (e) { return []; } }
  function normalsOf(p) {
    var hit = readNormCache().filter(function (x) { return x && x.n && x.n.from === NORM_FROM && x.n.to === NORM_TO && x.n.half === HALF && samePlace(x, p); })[0];
    return hit ? hit.n : { from: NORM_FROM, to: NORM_TO, half: HALF, d: {} };
  }
  function storeNormals(p, n) {
    if (!kept(p)) return;   // a temporary place's usual weather stays in memory only (2026-12-14)
    try {
      var c = readNormCache().filter(function (x) { return x && !samePlace(x, p); });
      c.unshift({ lat: p.lat, lon: p.lon, n: n });
      localStorage.setItem(NORM_KEY, JSON.stringify(c.slice(0, NORM_KEEP)));
    } catch (e) { /* private mode, or full */ }
  }

  /* ---------------- the forecasts ---------------- */

  function seasonalUrl(p, model) {
    var u = new URL(SEASONAL_API);
    u.searchParams.set('latitude', p.lat); u.searchParams.set('longitude', p.lon); u.searchParams.set('timezone', 'auto');
    u.searchParams.set('models', model);
    return u;
  }
  function runsUrl(p) {
    var u = seasonalUrl(p, 'ecmwf_ec46');
    u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min,precipitation_sum');
    u.searchParams.set('forecast_days', DAYS);
    return u;
  }
  function meansUrl(p) {
    var u = seasonalUrl(p, 'ecmwf_seasonal_ensemble_mean_seamless');
    u.searchParams.set('timezone', 'GMT');   // ECMWF's weeks run Monday 00 UTC to Monday; local time would shift their dates
    u.searchParams.set('weekly', 'temperature_2m_anomaly,temperature_2m_anomaly_gt0,precipitation_mean,precipitation_anomaly,precipitation_anomaly_gt0');
    u.searchParams.set('monthly', 'temperature_2m_anomaly,precipitation_mean,precipitation_anomaly');
    return u;
  }
  // one array of run values per day: the control run ("temperature_2m_max") and its 50 members
  function runs(daily, base) {
    var keys = Object.keys(daily).filter(function (k) { return k === base || k.indexOf(base + '_member') === 0; });
    return daily.time.map(function (t, i) {
      return keys.map(function (k) { return daily[k][i]; }).filter(function (v) { return v != null; });
    });
  }
  function pctOfUsual(mean, anom, floor) {
    if (mean == null || anom == null) return null;
    var was = mean - anom;
    return was >= floor ? Math.round(100 * mean / was) : null;
  }
  // the week (from the weekly answer, Monday dates in GMT) that a local date falls in
  function weekIndex(w, iso) {
    for (var k = 0; k < w.time.length; k++) if (w.time[k] <= iso && iso <= addDays(w.time[k], 6)) return k;
    return -1;
  }
  // The model's warm (+) or cold (-) bias here for one quantity: the runs' average over the days, less the
  // forecast's own signal (the weekly anomaly of the day's week), less ERA5's usual average for the day.
  function biasOf(days, w, runsOf, usualOf) {
    var s = 0, n = 0;
    days.forEach(function (x) {
      var k = weekIndex(w, x.date), a = k < 0 ? null : w.temperature_2m_anomaly[k], u = usualOf(x.u), v = runsOf(x);
      if (a == null || u == null || !v.length) return;
      s += avg(v) - a - u; n++;
    });
    return n >= 14 ? s / n : 0;
  }

  function analyse(ec, mw, N) {
    var d = ec.daily, w = mw.weekly && mw.weekly.time ? mw.weekly : { time: [], temperature_2m_anomaly: [] };
    var HI = runs(d, 'temperature_2m_max'), LO = runs(d, 'temperature_2m_min'), PR = runs(d, 'precipitation_sum');
    var raw = [];
    d.time.forEach(function (t, i) { if (HI[i].length >= 10 && LO[i].length >= 10) raw.push({ date: t, hi: HI[i], lo: LO[i], pr: PR[i], u: usual(N, t) }); });
    var biasHi = biasOf(raw, w, function (x) { return x.hi; }, function (u) { return u.hiAvg; });
    var biasLo = biasOf(raw, w, function (x) { return x.lo; }, function (u) { return u.loAvg; });
    // how often the runs rain in their later weeks, against ERA5's usual for those days
    var fm = 0, fe = 0, c = 0;
    raw.forEach(function (x, i) {
      if (i < 14 || !x.pr.length || x.u.wet == null) return;
      fm += x.pr.filter(function (v) { return v >= WET_MM; }).length / x.pr.length; fe += x.u.wet / 100; c++;
    });
    var rainScale = c >= 14 && fm / c > 0.03 && fe / c > 0.03 ? Math.max(0.5, Math.min(2, fe / fm)) : 1;
    var days = raw.map(function (x) {
      var hi = x.hi.map(function (v) { return v - biasHi; }).sort(num), lo = x.lo.map(function (v) { return v - biasLo; }).sort(num), u = x.u;
      var wetRuns = x.pr.filter(function (v) { return v >= WET_MM; }).length;
      return { date: x.date, k: daysBetween(d.time[0], x.date), n: hi.length,
        hi10: quant(hi, 0.1), hi50: quant(hi, 0.5), hi90: quant(hi, 0.9), lo10: quant(lo, 0.1), lo50: quant(lo, 0.5), lo90: quant(lo, 0.9),
        rainN: x.pr.length, wetN: wetRuns, rain: x.pr.length ? Math.min(100, Math.round(100 * rainScale * wetRuns / x.pr.length)) : null,
        warmN: u.hi50 == null ? null : hi.filter(function (v) { return v > u.hi50; }).length,
        u: u };
    });
    // how wide the runs spread compared with the usual range (highs and lows together), per day; the
    // forecast stops knowing more than usual on the first of three days in a row at KNOW or more
    var ratio = days.map(function (x) {
      var a = (x.hi90 - x.hi10) / Math.max(0.5, x.u.hi90 - x.u.hi10), b = (x.lo90 - x.lo10) / Math.max(0.5, x.u.lo90 - x.u.lo10);
      return isFinite(a) && isFinite(b) ? (a + b) / 2 : null;
    });
    var know = null;
    for (var i = 0; i + 2 < ratio.length; i++) {
      if (ratio[i] >= KNOW && ratio[i + 1] >= KNOW && ratio[i + 2] >= KNOW) { know = days[i].k; break; }
    }
    var weeks = [];
    w.time.forEach(function (t, k) {
      if (addDays(t, 6) < d.time[0] || w.temperature_2m_anomaly[k] == null) return;   // over, or past the model
      weeks.push({ start: t, anom: w.temperature_2m_anomaly[k], warm: w.temperature_2m_anomaly_gt0[k], wet: w.precipitation_anomaly_gt0[k],
        rain: pctOfUsual(w.precipitation_mean[k], w.precipitation_anomaly[k], 2) });
    });
    var m = mw.monthly || { time: [] }, months = [];
    m.time.forEach(function (t, k) {
      if (m.temperature_2m_anomaly[k] == null) return;
      months.push({ start: t, anom: m.temperature_2m_anomaly[k], rain: pctOfUsual(m.precipitation_mean[k], m.precipitation_anomaly[k], 5) });
    });
    return { today: d.time[0], days: days, ratio: ratio, know: know, biasHi: biasHi, biasLo: biasLo, rainScale: rainScale,
      weeks: weeks, months: months, N: N };
  }
  function dayOf(A, iso) { return A.days.filter(function (x) { return x.date === iso; })[0] || null; }

  /* ---------------- words ---------------- */

  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function tv(c) { return Math.round(state.imperial ? c * 1.8 + 32 : c); }
  function T(c) { if (c == null) return '–'; var v = tv(c); return (v < 0 ? '−' + (-v) : String(v)) + '°'; }
  // "25–33°", or "−2° to 13°" where a minus sign would sit next to the dash
  function range(a, b) {
    if (a == null || b == null) return '–';
    var x = tv(a), y = tv(b);
    return x < 0 || y < 0 ? T(a) + ' to ' + T(b) : x + '–' + y + '°';
  }
  function D(dc) { return (state.imperial ? dc * 1.8 : dc).toFixed(1) + '°'; }
  function signed(dc) { var v = state.imperial ? dc * 1.8 : dc; return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(1) + '°'; }
  function ofRuns(k, n) { return k + ' of ' + n + ' runs'; }
  function lean(p, up, down) { return p == null ? 'No forecast' : p >= LIKELY ? up : p <= 100 - LIKELY ? down : 'No clear lean'; }
  function usualLine(u) {
    if (u.hi10 == null) return 'The usual weather for this date could not be looked up.';
    return 'Usual for the date (' + NORM_FROM + '–' + NORM_TO + '): highs ' + range(u.hi10, u.hi90) + ', lows ' + range(u.lo10, u.lo90) +
      (u.wet == null ? '.' : ', rain on ' + u.wet + '% of days.');
  }
  function rainSentence(x, U) {
    if (x.rain == null) return '';
    var s = 'Chance of rain (1 mm or more): about ' + x.rain + '%';
    if (U.wet == null) return s + '.';
    var diff = x.rain - U.wet;
    return s + ', against ' + U.wet + '% of days usually' + (diff >= 15 ? ': wetter than usual.' : diff <= -15 ? ': drier than usual.' : '.');
  }
  function weekSentence(wk) {
    var t = wk.warm >= LIKELY ? 'likely warmer than usual' : wk.warm <= 100 - LIKELY ? 'likely cooler than usual' : 'no clear lean on temperature';
    var r = wk.wet >= LIKELY ? 'likely wetter' : wk.wet <= 100 - LIKELY ? 'likely drier' : 'no clear lean on rain';
    return 'For the week of ' + shortDay(wk.start) + ' as a whole: ' + t + ' (' + wk.warm + '% of runs warmer) and ' + r + ' (' + wk.wet + '% of runs wetter).';
  }
  function weekOf(A, iso) { return A.weeks.filter(function (w) { return w.start <= iso && iso <= addDays(w.start, 6); })[0] || null; }
  function monthOf(A, iso) { return A.months.filter(function (m) { return m.start.slice(0, 7) === iso.slice(0, 7); })[0] || null; }
  function monthWords(m) {
    var t = Math.abs(m.anom) < 0.3 ? 'close to usual for temperature' : 'about ' + D(Math.abs(m.anom)) + (m.anom > 0 ? ' warmer' : ' cooler') + ' than usual';
    var r = m.rain == null ? '' : m.rain >= 85 && m.rain <= 115 ? ', with close to the usual rain' : ', with about ' + m.rain + '% of the usual rain';
    return t + r;
  }
  function away(n) { return n === 0 ? 'today' : n === 1 ? 'tomorrow' : n + ' days away'; }

  // The answer for the chosen date, as HTML. What it says depends on how far ahead the date is.
  function answerHTML(A, iso) {
    var n = daysBetween(A.today, iso), p = esc(state.place.name || 'this place');
    if (n < 0) return '<p>That date has passed. Pick one from today on.</p>';
    var head = '<h3>' + esc(dayName(iso, n > 300)) + ' in ' + p + ', ' + away(n) + '</h3>';
    var U = usual(A.N, iso), x = dayOf(A, iso);
    if (x) {
      var eff = A.know == null ? 14 : A.know, rain = rainSentence(x, U);
      if (n < eff) {
        return head + '<p class="lr-verdict">Still inside the range where the forecast knows more than the usual weather.</p>' +
          '<p>High most likely ' + range(x.hi10, x.hi90) + ' (middle of the runs ' + T(x.hi50) + '), low ' + range(x.lo10, x.lo90) + '. ' + rain + '</p>' +
          '<p class="lr-usual">' + usualLine(U) + '</p>' +
          (n <= 9 ? '<p><a id="toForecast2" href="' + esc(forecastHref()) + '">See the next 10 days from all nine models</a></p>' : '');
      }
      var wk = weekOf(A, iso), warm = x.warmN == null ? null : Math.round(100 * x.warmN / x.n);
      var leanTxt = warm == null ? '' : warm >= LIKELY ? 'They lean warmer than usual: ' + ofRuns(x.warmN, x.n) + ' put the high above the usual middle (' + T(U.hi50) + ').'
        : warm <= 100 - LIKELY ? 'They lean cooler than usual: only ' + ofRuns(x.warmN, x.n) + ' put the high above the usual middle (' + T(U.hi50) + ').'
          : 'No clear lean: ' + ofRuns(x.warmN, x.n) + ' put the high above the usual middle (' + T(U.hi50) + '), about as many as below.';
      return head + '<p class="lr-verdict">Too far ahead for a day-by-day forecast: the 51 runs now spread about as widely as the weather usually does at this time of year.</p>' +
        '<p>What they still say: highs ' + range(x.hi10, x.hi90) + ', lows ' + range(x.lo10, x.lo90) + '. ' + leanTxt + ' ' + rain + '</p>' +
        (wk ? '<p>' + esc(weekSentence(wk)) + '</p>' : '') +
        '<p class="lr-usual">' + usualLine(U) + '</p>';
    }
    var mo = monthOf(A, iso);
    if (mo) {
      return head + '<p class="lr-verdict">Past the 46-day forecast. Only the seasonal forecast reaches it, and only for the month as a whole.</p>' +
        '<p>' + esc(monthName(iso)) + ' as a whole: ' + monthWords(mo) + ' (the average of ECMWF SEAS5\'s 51 runs). That shifts the odds a little; it says nothing about the day itself.</p>' +
        '<p class="lr-usual">' + usualLine(U) + '</p>';
    }
    return head + '<p class="lr-verdict">No forecast reaches that far. All anyone can say is what is usual.</p><p class="lr-usual">' + usualLine(U) + '</p>';
  }

  function weeksHTML(A) {
    if (!A.weeks.length) return '<p class="acc-note">No weekly forecast for this place.</p>';
    var h = '<table class="acc lr-table"><thead><tr><th scope="col">Week</th><th scope="col">Temperature</th><th scope="col">Rain</th></tr></thead><tbody>';
    A.weeks.forEach(function (w, i) {
      var end = addDays(w.start, 6), dates = w.start.slice(5, 7) === end.slice(5, 7)
        ? fmt(w.start, { day: 'numeric' }) + '–' + shortDay(end) : shortDay(w.start) + ' – ' + shortDay(end);
      h += '<tr><th scope="row">' + (i === 0 && w.start <= A.today ? 'This week<span class="org">' + esc(dates) + '</span>' : esc(dates)) + '</th>' +
        '<td><strong>' + lean(w.warm, 'Likely warmer', 'Likely cooler') + '</strong><span class="org">' + w.warm + '% of runs warmer than usual · ' + signed(w.anom) + ' on average</span></td>' +
        '<td><strong>' + lean(w.wet, 'Likely wetter', 'Likely drier') + '</strong><span class="org">' + w.wet + '% of runs wetter than usual' +
        (w.rain == null ? ' · usually dry' : ' · about ' + w.rain + '% of the usual rain') + '</span></td></tr>';
    });
    return h + '</tbody></table>';
  }
  function monthsHTML(A) {
    var ms = A.months.filter(function (m) { return m.start.slice(0, 7) > A.today.slice(0, 7); });
    if (!ms.length) return '<p class="acc-note">No seasonal forecast for this place.</p>';
    var h = '<table class="acc lr-table"><thead><tr><th scope="col">Month</th><th scope="col">Temperature</th><th scope="col">Rain</th></tr></thead><tbody>';
    ms.forEach(function (m) {
      var t = Math.abs(m.anom) < 0.3 ? 'Close to usual' : 'About ' + D(Math.abs(m.anom)) + (m.anom > 0 ? ' warmer' : ' cooler');
      var r = m.rain == null ? 'Usually dry' : m.rain >= 85 && m.rain <= 115 ? 'Close to usual' : 'About ' + m.rain + '% of usual';
      h += '<tr><th scope="row">' + esc(fmt(m.start, { month: 'long', year: 'numeric' })) + '</th><td>' + t + '</td><td>' + r + '</td></tr>';
    });
    return h + '</tbody></table>';
  }
  function biasText(A) {
    var out = [];
    function how(b, what) { return Math.abs(b) < 0.3 ? 'about right on ' + what : 'about ' + D(Math.abs(b)) + (b > 0 ? ' warm' : ' cold') + ' on ' + what; }
    if (Math.abs(A.biasHi) >= 0.5 || Math.abs(A.biasLo) >= 0.5) {
      out.push('At this spot ECMWF\'s long-range model runs ' + how(A.biasHi, 'highs') + ' and ' + how(A.biasLo, 'lows') +
        ' compared with the ERA5 record, so its runs are shifted to match.');
    }
    if (A.rainScale < 0.87) out.push('It also gives rain (1 mm or more) on about ' + Math.round(100 / A.rainScale - 100) + '% more days than the record shows here, so its rain chances are scaled down to match.');
    if (A.rainScale > 1.15) out.push('It also gives rain (1 mm or more) on about ' + Math.round(100 - 100 / A.rainScale) + '% fewer days than the record shows here, so its rain chances are scaled up to match.');
    return out.join(' ');
  }
  function readoutText(x) {
    if (!x) return '';
    return dayName(x.date) + ': highs ' + range(x.hi10, x.hi90) + ' (usually ' + range(x.u.hi10, x.u.hi90) + '), lows ' + range(x.lo10, x.lo90) +
      ' (usually ' + range(x.u.lo10, x.u.lo90) + ')' + (x.rain == null ? '' : ', chance of rain about ' + x.rain + '%' + (x.u.wet == null ? '' : ' (usually ' + x.u.wet + '%)')) + '.';
  }

  /* ---------------- the chart (SVG, sized to its box; presentation via classes, no inline styles) ---------------- */

  var SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs, cls) {
    var e = document.createElementNS(SVGNS, tag);
    for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k)) e.setAttribute(k, attrs[k]);
    if (cls) e.setAttribute('class', cls);
    return e;
  }
  var geo = null;   // the last drawing's geometry, for pointer -> day
  function drawChart(A) {
    var box = $('#chart'), W = Math.max(280, box.clientWidth), narrow = W < 520;
    var L = 34, R = 8, Tp = 24, rainH = 34, gap = 14, xH = 20, plotH = narrow ? 190 : 230, H = Tp + plotH + gap + rainH + xH;
    var n = A.days[A.days.length - 1].k + 1, step = (W - L - R) / Math.max(1, n - 1);
    var lo = Infinity, hi = -Infinity;
    A.days.forEach(function (x) {
      [x.lo10, x.u.lo10].forEach(function (v) { if (v != null && v < lo) lo = v; });
      [x.hi90, x.u.hi90].forEach(function (v) { if (v != null && v > hi) hi = v; });
    });
    var f = state.imperial ? function (c) { return c * 1.8 + 32; } : function (c) { return c; };
    var vlo = Math.floor(f(lo) - 1), vhi = Math.ceil(f(hi) + 1), tick = vhi - vlo > 40 ? 10 : 5;
    vlo = Math.floor(vlo / tick) * tick; vhi = Math.ceil(vhi / tick) * tick;
    var X = function (i) { return L + i * step; };
    var Y = function (c) { return Tp + plotH * (1 - (f(c) - vlo) / (vhi - vlo)); };
    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, width: W, height: H, role: 'img',
      'aria-label': 'Chart of the next ' + n + ' days: the range of the forecast highs and lows against the usual range, and the chance of rain' });
    // grid and temperature axis
    for (var v = vlo; v <= vhi; v += tick) {
      var gy = Tp + plotH * (1 - (v - vlo) / (vhi - vlo));
      svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: gy, y2: gy }, 'lr-grid'));
      var tl = svgEl('text', { x: L - 5, y: gy + 4, 'text-anchor': 'end' });
      tl.textContent = (v < 0 ? '−' + (-v) : v) + '°';
      svg.appendChild(tl);
    }
    // selected day
    if (state.date) {
      var si = daysBetween(A.today, state.date);
      if (si >= 0 && si < n) svg.appendChild(svgEl('rect', { x: X(si) - Math.max(3, step / 2), y: Tp, width: Math.max(6, step), height: plotH + gap + rainH }, 'lr-sel'));
    }
    function band(a, b, cls) {   // area between two series (skipping days without both)
      var top = [], bot = [];
      A.days.forEach(function (x) { var p = a(x), q = b(x); if (p != null && q != null) { top.push(X(x.k) + ',' + Y(q)); bot.unshift(X(x.k) + ',' + Y(p)); } });
      if (top.length > 1) svg.appendChild(svgEl('polygon', { points: top.concat(bot).join(' ') }, cls));
    }
    function line(a, cls) {
      var pts = [];
      A.days.forEach(function (x) { var p = a(x); if (p != null) pts.push(X(x.k) + ',' + Y(p)); });
      if (pts.length > 1) svg.appendChild(svgEl('polyline', { points: pts.join(' ') }, cls));
    }
    band(function (x) { return x.u.hi10; }, function (x) { return x.u.hi90; }, 'lr-nband');
    band(function (x) { return x.u.lo10; }, function (x) { return x.u.lo90; }, 'lr-nband');
    line(function (x) { return x.u.hi50; }, 'lr-nmid');
    line(function (x) { return x.u.lo50; }, 'lr-nmid');
    band(function (x) { return x.lo10; }, function (x) { return x.lo90; }, 'lr-lband');
    band(function (x) { return x.hi10; }, function (x) { return x.hi90; }, 'lr-hband');
    line(function (x) { return x.lo50; }, 'lr-lmid');
    line(function (x) { return x.hi50; }, 'lr-hmid');
    // rain strip: the (scaled) chance of a wet day, and the usual % as a line
    var ry = Tp + plotH + gap, bw = Math.max(1.5, step * 0.7), uPts = [];
    A.days.forEach(function (x) {
      if (x.rain) svg.appendChild(svgEl('rect', { x: X(x.k) - bw / 2, y: ry + rainH * (1 - x.rain / 100), width: bw, height: rainH * x.rain / 100 }, 'lr-rain'));
      if (x.u.wet != null) uPts.push(X(x.k) + ',' + (ry + rainH * (1 - x.u.wet / 100)));
    });
    if (uPts.length > 1) svg.appendChild(svgEl('polyline', { points: uPts.join(' ') }, 'lr-rainusual'));
    svg.appendChild(svgEl('line', { x1: L, x2: W - R, y1: ry + rainH, y2: ry + rainH }, 'lr-axis'));
    var rl = svgEl('text', { x: L - 5, y: ry + rainH / 2 + 4, 'text-anchor': 'end' });
    rl.textContent = 'Rain';
    svg.appendChild(rl);
    // the day the forecast stops knowing more than usual
    if (A.know != null) {
      var kx = X(A.know);
      svg.appendChild(svgEl('line', { x1: kx, x2: kx, y1: Tp - 6, y2: ry + rainH }, 'lr-know'));
      var right = kx < W - 170;
      var kt = svgEl('text', { x: right ? kx + 5 : kx - 5, y: Tp - 9, 'text-anchor': right ? 'start' : 'end' }, 'lr-knowtxt');
      var kd = addDays(A.today, A.know);
      kt.textContent = narrow ? 'From ' + shortDay(kd) + ': no better than usual' : 'From ' + shortDay(kd) + ', the forecast knows no more than usual';
      svg.appendChild(kt);
    }
    // date labels, a week apart
    for (var i = 0; i < n; i += 7) {
      var xl = svgEl('text', { x: X(i), y: H - 5, 'text-anchor': i === 0 ? 'start' : 'middle' });
      xl.textContent = i === 0 ? 'Today' : shortDay(addDays(A.today, i));
      svg.appendChild(xl);
    }
    var hover = svgEl('line', { x1: 0, x2: 0, y1: Tp, y2: ry + rainH }, 'lr-hover');
    hover.setAttribute('visibility', 'hidden');
    svg.appendChild(hover);
    box.textContent = '';
    box.appendChild(svg);
    geo = { L: L, step: step, n: n, svg: svg, hover: hover, X: X };
  }
  function dayAt(ev) {
    if (!geo) return -1;
    var r = geo.svg.getBoundingClientRect(), x = (ev.clientX - r.left) * (geo.svg.viewBox.baseVal.width / r.width);
    var i = Math.round((x - geo.L) / geo.step);
    return i < 0 || i >= geo.n ? -1 : i;
  }

  /* ---------------- browser state (as accuracy.js) ---------------- */

  var $ = function (s) { return document.querySelector(s); };
  var OWN_KEY = 'cw-30-v1', MAIN_KEY = 'cw-v3', MAX_PLACES = 10;
  var state = { place: null, places: [], date: null, imperial: false, dark: false, enabled: {} };
  var data = {}, seq = 0, searchSeq = 0, SLOW_MS = 6000, current = null;

  function readJson(k) { try { return JSON.parse(localStorage.getItem(k) || 'null') || {}; } catch (e) { return {}; } }
  function param(q, k) {
    var v = q.get(k);
    for (var i = 0; v && i < 2 && /%[0-9A-Fa-f]{2}/.test(v); i++) {
      try { v = decodeURIComponent(v); } catch (e) { break; }
    }
    return v;
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function setStatus(msg, err, again) {
    var s = $('#status');
    s.textContent = msg || '';
    s.classList.toggle('err', !!err);
    if (again) {
      var b = el('button', 'ghost again', 'Try again');
      b.type = 'button';
      b.addEventListener('click', again);
      s.appendChild(document.createTextNode(' '));
      s.appendChild(b);
    }
  }
  function samePlace(a, b) { return Math.abs(a.lat - b.lat) < 0.0005 && Math.abs(a.lon - b.lon) < 0.0005; }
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
  function writeMain() {
    try {
      var m = readJson(MAIN_KEY);
      m.places = state.places;
      if (!(state.place && state.place.linked)) m.place = state.place && !state.place.temp ? state.place : null;   // a tmp=1 place leaves the saved one be
      localStorage.setItem(MAIN_KEY, JSON.stringify(m));
    } catch (e) { /* private mode etc. */ }
  }
  function setPlace(p) { state.place = rememberPlace(p); writeMain(); run(); return state.place; }
  function forgetPlace(i) {
    var gone = state.places[i];
    if (!gone) return;
    state.places.splice(i, 1);
    forgetCaches(gone);
    if (gone === state.place) {
      var next = state.places[i - 1] || state.places[i] || null;
      if (next) { setPlace(next); return; }
      // keep showing it, unsaved, and out of the address (gone), so a reload does not add it back
      state.place = { name: gone.name, where: gone.where, lat: gone.lat, lon: gone.lon, temp: true, gone: true };
    }
    writeMain(); renderPlace(); save();
    if (current) renderAnswer();   // its "See the next 10 days" link
  }
  // Coordinates are stored only for a place in the recent list, and a removed place leaves the colour-theme and
  // usual-weather caches too: as app.js's kept() and forgetCaches() (2026-12-14) - keep the three pages in step.
  function kept(p) { return !!p && state.places.some(function (x) { return samePlace(x, p); }); }
  function forgetCaches(p) {
    try {
      var s = JSON.parse(localStorage.getItem(SKY_KEY) || 'null');
      if (s && samePlace(s, p)) localStorage.removeItem(SKY_KEY);
      var n = readNormCache();
      if (n.some(function (x) { return x && samePlace(x, p); })) {
        localStorage.setItem(NORM_KEY, JSON.stringify(n.filter(function (x) { return x && !samePlace(x, p); })));
      }
    } catch (e) { /* private mode etc. */ }
  }
  function renderTabs() {
    var nav = $('#tabs');
    nav.textContent = '';
    nav.hidden = !state.places.length;
    state.places.forEach(function (p, i) {
      var tab = el('div', 'tab' + (p === state.place ? ' on' : ''));
      var go = el('button', 'go', p.name || (p.lat.toFixed(2) + ', ' + p.lon.toFixed(2)));
      go.type = 'button'; go.dataset.i = i; go.title = p.where || '';
      if (p === state.place) go.setAttribute('aria-current', 'true');
      var x = el('button', 'x', '×');
      x.type = 'button'; x.dataset.x = i;
      x.title = 'Remove ' + (p.name || 'this place') + ' from the list';
      x.setAttribute('aria-label', x.title);
      tab.appendChild(go); tab.appendChild(x);
      nav.appendChild(tab);
    });
  }
  function renderPlace() {
    renderTabs();
    var p = state.place;
    $('#placeName').textContent = p ? p.name : 'Choose a place';
    $('#placeMeta').textContent = p ? (p.where ? p.where + ' · ' : '') + p.lat.toFixed(2) + ', ' + p.lon.toFixed(2) : 'Search above, or press Find me';
  }
  function validDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !isNaN(Date.parse(s + 'T12:00:00Z')); }

  // The link's view after "#" (kept out of the server logs) or, from an older link, after "?": as app.js's linkParams,
  // with the same reload when a different view is pasted over the "#".
  function linkParams() {
    var q = new URLSearchParams(location.search);
    new URLSearchParams(location.hash.slice(1)).forEach(function (v, k) { q.set(k, v); });
    return q;
  }
  var lastHash = location.hash;
  window.addEventListener('hashchange', function () {
    if (location.hash !== lastHash && new URLSearchParams(location.hash.slice(1)).has('at')) location.reload();
  });

  function load() {
    var main = readJson(MAIN_KEY), own = readJson(OWN_KEY), q = linkParams();
    state.dark = main.mode === 'dark';
    if (state.dark) document.documentElement.setAttribute('data-mode', 'dark');
    state.enabled = main.enabled || {};
    state.imperial = main.units === 'imperial';
    state.places = (Array.isArray(main.places) ? main.places : []).filter(function (p) { return p && isFinite(+p.lat) && isFinite(+p.lon); })
      .map(function (p) { return { name: p.name || '', where: p.where || '', lat: +p.lat, lon: +p.lon, used: +p.used || 0 }; });
    if (main.place && isFinite(+main.place.lat) && isFinite(+main.place.lon)) {
      state.place = state.places.filter(function (p) { return samePlace(p, main.place); })[0] ||
        rememberPlace({ name: main.place.name || '', where: main.place.where || '', lat: +main.place.lat, lon: +main.place.lon });
    }
    if (validDate(own.date) && own.date >= localToday()) state.date = own.date;
    var at = (param(q, 'at') || '').split(',');
    if (at.length === 2 && isFinite(+at[0]) && isFinite(+at[1]) && Math.abs(+at[0]) <= 90 && Math.abs(+at[1]) <= 180) {
      var linked = { name: param(q, 'n') || (+at[0]).toFixed(2) + ', ' + (+at[1]).toFixed(2), where: param(q, 'w') || '', lat: +at[0], lon: +at[1] };
      // tmp=1: the forecast page's "show, don't remember" place (whatsacross.com's "Weather here"), passed on by its link
      if (q.get('tmp') === '1') { linked.temp = true; linked.linked = true; state.place = linked; }
      else { state.place = rememberPlace(linked); writeMain(); }
    }
    if (validDate(q.get('d'))) state.date = q.get('d');
  }
  function forecastHref() {
    if (!state.place) return '/';
    var f = new URLSearchParams();
    f.set('at', state.place.lat.toFixed(4) + ',' + state.place.lon.toFixed(4));
    if (state.place.name) f.set('n', state.place.name);
    if (state.place.where) f.set('w', state.place.where);
    if (state.place.temp) f.set('tmp', '1');   // a tmp=1 place, or a removed one still on show
    return '/#' + f.toString();
  }
  function save() {
    try { localStorage.setItem(OWN_KEY, JSON.stringify({ date: state.date })); } catch (e) { /* private mode */ }
    if (!state.place) return;
    var q = new URLSearchParams();
    if (!state.place.gone) {   // a removed place stays out of the address
      q.set('at', state.place.lat.toFixed(4) + ',' + state.place.lon.toFixed(4));
      if (state.place.name) q.set('n', state.place.name);
      if (state.place.where) q.set('w', state.place.where);
    }
    if (state.place.linked) q.set('tmp', '1');
    if (state.date) q.set('d', state.date);
    var s = q.toString();
    history.replaceState(null, '', location.pathname + (s ? '#' + s : '')); lastHash = location.hash;
  }

  /* Colour mode, as on the other pages - skyClass is a copy of app.js's, keep the two in step. */
  var SKY_KEY = 'cw-sky-v1', skySeq = 0;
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
  function setSky(s) {
    var root = document.documentElement;
    if (s.sky) root.setAttribute('data-sky', s.sky); else root.removeAttribute('data-sky');
    if (s.night) root.setAttribute('data-night', '1'); else root.removeAttribute('data-night');
    var meta = $('meta[name="theme-color"]'), bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (meta && bg) meta.setAttribute('content', bg);
  }
  function nightGuess(p) {
    var n = new Date(), h = (n.getUTCHours() + n.getUTCMinutes() / 60 + p.lon / 15 + 48) % 24;
    return h < 6 || h >= 18;
  }
  function refreshSky() {
    if (state.dark || !state.place) return;
    var p = state.place, c = readJson(SKY_KEY), mine = ++skySeq, cached = c.t && samePlace(c, p);
    if (cached && Date.now() - c.t < 30 * 60e3) { setSky(c); return; }
    if (!cached) setSky({ sky: '', night: nightGuess(p) });
    var ids = SKY_MODELS.filter(function (id) { return state.enabled[id] !== false; });
    var u = new URL('https://api.open-meteo.com/v1/forecast');
    u.searchParams.set('latitude', p.lat); u.searchParams.set('longitude', p.lon); u.searchParams.set('timezone', 'auto');
    u.searchParams.set('current', 'is_day'); u.searchParams.set('hourly', 'weather_code,is_day');
    u.searchParams.set('forecast_days', '1'); u.searchParams.set('models', ids.join(','));
    getJson(u, 'Open-Meteo').then(function (j) {
      if (mine !== skySeq || !j.current || !j.hourly) return;
      var now = String(j.current.time).slice(0, 13), i = -1, counts = {}, best = null, day = null;
      for (var k = 0; k < j.hourly.time.length; k++) if (j.hourly.time[k].slice(0, 13) === now) { i = k; break; }
      if (i < 0) return;
      ids.forEach(function (id) {
        var code = (j.hourly['weather_code_' + id] || [])[i], d = (j.hourly['is_day_' + id] || [])[i];
        if (code != null) { counts[code] = (counts[code] || 0) + 1; if (best == null || counts[code] > counts[best]) best = code; }
        if (day == null && d != null) day = d;
      });
      if (day == null) day = j.current.is_day;
      var s = { sky: skyClass(best == null ? null : +best), night: day === 0 };
      setSky(s);
      if (!kept(p)) return;   // a temporary place leaves no coordinates behind
      try { localStorage.setItem(SKY_KEY, JSON.stringify({ lat: p.lat, lon: p.lon, sky: s.sky, night: s.night, t: Date.now() })); } catch (e) { /* private mode */ }
    }).catch(function () { /* keep the guess */ });
  }

  /* Deadlines and retries, as accuracy.js's getJson (Open-Meteo issue 2329, November 2026). */
  var WAIT_MS = 10000, PAUSE_MS = 1000, TRIES = 3;
  function getJson(u, what, tries) {
    var url = u.toString(), n = 0;
    function attempt() {
      n++;
      var ctl = window.AbortController ? new AbortController() : null, late = false;
      var timer = ctl ? setTimeout(function () { late = true; ctl.abort(); }, WAIT_MS * n) : null;
      return fetch(url, { cache: 'no-store', signal: ctl ? ctl.signal : undefined }).then(function (r) {
        if (r.ok) return r.json();
        // Open-Meteo answers 429 both for "Too many concurrent requests" (asked again after a pause:
        // seen 2026-11-30 when two places' requests overlapped) and for its minute/hour/day limits (not)
        return r.json().catch(function () { return {}; }).then(function (j) {
          var e = new Error(what + ' answered ' + r.status);
          e.status = r.status; e.busy = r.status === 429 && /concurrent/i.test(j && j.reason || '');
          throw e;
        });
      }).then(function (j) {
        clearTimeout(timer);
        if (j && j.error) throw new Error(what + ': ' + (j.reason || 'error'));
        return j;
      }, function (e) {
        clearTimeout(timer);
        if (late) e = new Error(what + ' is not answering');
        if ((e.status >= 400 && e.status < 500 && !e.busy) || n >= (tries || 1)) throw e;
        return new Promise(function (go) { setTimeout(go, late ? 0 : PAUSE_MS * n); }).then(attempt);
      });
    }
    return attempt();
  }
  // the usual weather for the dates from..to, asked for only if this browser does not have it yet
  // The 15 small requests go out at most AT_ONCE at a time: the archive refuses too many open at once.
  var AT_ONCE = 6;
  function inTurn(jobs) {
    var out = new Array(jobs.length), next = 0, lanes = [];
    function lane() {
      if (next >= jobs.length) return Promise.resolve();
      var i = next++;
      return jobs[i]().then(function (v) { out[i] = v; return lane(); });
    }
    for (var k = 0; k < Math.min(AT_ONCE, jobs.length); k++) lanes.push(lane());
    return Promise.all(lanes).then(function () { return out; });
  }
  function ensureNormals(p, N, from, to) {
    if (hasNormals(N, from, to)) return Promise.resolve(N);
    return inTurn(normUrls(p, from, to).map(function (u) { return function () { return getJson(u, "Open-Meteo's ERA5 archive", TRIES); }; }))
      .then(function (answers) { addNormals(N, answers, from, to); storeNormals(p, N); return N; });
  }
  function failText(e) {
    if (e && e.busy) return 'Open-Meteo\'s free service is busy with other requests from this connection. Try again in a moment.';
    if (e && e.status === 429) return 'Open-Meteo\'s free service has had too many requests from this connection recently. Try again in a minute.';
    return 'Could not load the long-range forecast: ' + String(e && e.message || e).replace(/\.$/, '') + '.';
  }

  /* ---------------- drawing ---------------- */

  function draw() {
    var A = current;
    if (!A) return;
    var maxD = addDays(A.today, MAX_AHEAD), inp = $('#when');
    inp.min = A.today; inp.max = maxD;
    if (!state.date || state.date < A.today || state.date > maxD) state.date = addDays(A.today, 28);
    inp.value = state.date;
    save();
    renderAnswer();
    drawChart(A);
    var x = dayOf(A, state.date);
    $('#readout').textContent = x ? readoutText(x) : 'Your date is past the chart: see the answer above.';
    $('#bias').textContent = biasText(A);
    $('#weeks').innerHTML = weeksHTML(A);
    $('#months').innerHTML = monthsHTML(A);
  }
  // A date past the 46 days needs the usual weather for its own weeks, looked up on demand.
  var ansSeq = 0;
  function renderAnswer() {
    var A = current, iso = state.date, p = state.place, mine = ++ansSeq;
    if (daysBetween(A.today, iso) >= 0 && !hasNormals(A.N, iso, iso)) {
      $('#answer').innerHTML = '<p class="lr-usual">Looking up the usual weather around ' + esc(dayName(iso, true)) + '…</p>';
      var show = function () { if (mine === ansSeq && current === A) $('#answer').innerHTML = answerHTML(A, iso); };
      ensureNormals(p, A.N, iso, iso).then(show, show);   // on failure the answer says the usual weather could not be looked up
      return;
    }
    $('#answer').innerHTML = answerHTML(A, iso);
  }
  function clearAll() {
    current = null; geo = null;
    ['#answer', '#chart', '#readout', '#bias', '#weeks', '#months'].forEach(function (s) { $(s).textContent = ''; });
  }

  function run() {
    renderPlace(); save(); refreshSky();
    var mine = ++seq;
    if (!state.place) { clearAll(); setStatus('Search for a place above, or press Find me.'); return; }
    var p = state.place, key = p.lat.toFixed(3) + '|' + p.lon.toFixed(3);
    if (data[key] && Date.now() - data[key].t < 3 * 3600e3) { setStatus(''); current = data[key].A; draw(); return; }
    clearAll();
    var fetching = 'Fetching 51 long-range runs and the usual weather here…';
    setStatus(fetching);
    setTimeout(function () {
      if (mine === seq && $('#status').textContent === fetching) setStatus(fetching + ' This is taking longer than usual, please wait.');
    }, SLOW_MS);
    // the usual weather for the chart's days: this device's today, a day either side, covers the place's
    var N = normalsOf(p), t0 = localToday();
    Promise.all([
      getJson(runsUrl(p), "Open-Meteo's seasonal forecast", TRIES),
      getJson(meansUrl(p), "Open-Meteo's seasonal forecast", TRIES),
      ensureNormals(p, N, addDays(t0, -1), addDays(t0, DAYS))
    ]).then(function (r) {
      if (mine !== seq) return;
      if (!r[0].daily || !r[0].daily.time || !r[0].daily.time.length) { setStatus('There is no long-range forecast for this place.', true); return; }
      var A = analyse(r[0], r[1], r[2]);
      if (!A.days.length) { setStatus('There is no long-range forecast for this place.', true); return; }
      data[key] = { A: A, t: Date.now() };
      current = A; setStatus(''); draw();
    }).catch(function (e) {
      if (mine !== seq) return;
      setStatus(failText(e), true, run);
    });
  }
  function pickDate(iso) {
    if (!validDate(iso)) return;
    state.date = iso;
    if (current) draw(); else save();
  }

  /* ---------------- place search: Photon (OpenStreetMap) first, Open-Meteo's geocoder as fallback ---------------- */
  function photonPlace(f) {
    var pr = f.properties || {};
    var name = pr.name || pr.city || pr.state || pr.country || '?', where = [];
    [pr.district, pr.locality, pr.city, pr.county, pr.state, pr.country].forEach(function (x) { if (x && x !== name && where.indexOf(x) < 0) where.push(x); });
    return { name: name, where: where.join(', '), type: (pr.osm_value || '').replace(/_/g, ' '),
      lat: +f.geometry.coordinates[1].toFixed(4), lon: +f.geometry.coordinates[0].toFixed(4) };
  }
  function geocode(q) {
    var u = new URL('https://photon.komoot.io/api/');
    u.searchParams.set('q', q); u.searchParams.set('limit', '8'); u.searchParams.set('lang', 'en');
    var om = function () {
      var v = new URL('https://geocoding-api.open-meteo.com/v1/search');
      v.searchParams.set('name', q); v.searchParams.set('count', '8'); v.searchParams.set('language', 'en'); v.searchParams.set('format', 'json');
      return getJson(v, 'Geocoder').then(function (j) {
        return (j.results || []).map(function (r) { return { name: r.name, where: [r.admin1, r.country].filter(Boolean).join(', '), type: '', lat: r.latitude, lon: r.longitude }; });
      });
    };
    return getJson(u, 'Photon').then(function (j) {
      var list = (j.features || []).map(photonPlace);
      return list.length ? list : om();
    }, om);
  }
  function showResults(list) {
    var ul = $('#locResults');
    ul.textContent = '';
    if (!list.length) ul.appendChild(el('li', 'empty', 'No places found'));
    list.forEach(function (p) {
      var b = el('button', null, p.name), li = el('li');
      b.type = 'button';
      if (p.type) b.appendChild(el('span', 'type', p.type));
      b.appendChild(el('span', 'where', (p.where ? p.where + ' · ' : '') + p.lat.toFixed(2) + ', ' + p.lon.toFixed(2)));
      b.addEventListener('click', function () { ul.hidden = true; $('#locInput').value = ''; setPlace(p); });
      li.appendChild(b); ul.appendChild(li);
    });
    ul.hidden = false;
  }
  var UA = navigator.userAgent;
  var IOS_APP = (/iPhone|iPad|iPod/.test(UA) || (/Macintosh/.test(UA) && navigator.maxTouchPoints > 1)) &&
    (navigator.standalone === true || matchMedia('(display-mode: standalone)').matches);
  function iosAppHint() {
    return 'Location is blocked. On ' + (/iPad|Macintosh/.test(UA) ? 'iPad' : 'iPhone') +
      ', an app added to the Home Screen needs Settings › Privacy & Security › Location Services › System Services › In-App Web Browsing switched on - then close this app fully (swipe it away in the app switcher) and open it again. Search for a place in the meantime.';
  }
  function findMe() {
    var btn = $('#findMe');
    btn.disabled = true;
    setStatus('Asking the browser for your location…');
    navigator.geolocation.getCurrentPosition(function (pos) {
      btn.disabled = false;
      var lat = +pos.coords.latitude.toFixed(2), lon = +pos.coords.longitude.toFixed(2);   // about 1 km, as app.js's findMe
      var place = setPlace({ name: 'Your location', where: '', lat: lat, lon: lon });
      var u = new URL('https://photon.komoot.io/reverse');
      u.searchParams.set('lat', lat); u.searchParams.set('lon', lon); u.searchParams.set('lang', 'en');
      getJson(u, 'Photon').then(function (j) {
        var f = j.features && j.features[0], pr = f && f.properties;
        if (!pr || state.place !== place) return;
        place.name = pr.district || pr.locality || pr.city || pr.county || pr.name || 'Your location';
        place.where = [pr.city, pr.state, pr.country].filter(function (x) { return x && x !== place.name; }).join(', ');
        writeMain(); renderPlace(); save();
        if (current) renderAnswer();
      }).catch(function () { /* keep "Your location" */ });
    }, function (err) {
      btn.disabled = false;
      if (IOS_APP && (err.code === 1 || err.code === 2)) { setStatus(iosAppHint(), true); return; }
      setStatus('Could not get your location (' + (err.code === 1 ? 'permission was refused' : err.code === 2 ? 'no position available' : 'it timed out') + '). Search for a place instead.', true);
    }, { timeout: 15000, maximumAge: 600000 });
  }

  document.addEventListener('DOMContentLoaded', function () {
    load();
    $('#tabs').addEventListener('click', function (e) {
      var x = e.target.closest('button.x');
      if (x) { forgetPlace(+x.dataset.x); return; }
      var go = e.target.closest('button.go');
      var p = go && state.places[+go.dataset.i];
      if (p && p !== state.place) setPlace(p);
    });
    $('#when').addEventListener('change', function () { pickDate(this.value); });
    $('#quick').addEventListener('click', function (e) {
      var b = e.target.closest('button');
      if (b) pickDate(addDays(current ? current.today : localToday(), +b.getAttribute('data-add')));
    });
    var chart = $('#chart');
    var dayUnder = function (e) { var i = dayAt(e); return i < 0 || !current ? null : dayOf(current, addDays(current.today, i)); };
    chart.addEventListener('click', function (e) {
      var x = dayUnder(e);
      if (x) pickDate(x.date);
    });
    chart.addEventListener('pointermove', function (e) {
      var x = dayUnder(e);
      if (!geo || !current) return;
      if (!x) { geo.hover.setAttribute('visibility', 'hidden'); return; }
      geo.hover.setAttribute('x1', geo.X(x.k)); geo.hover.setAttribute('x2', geo.X(x.k));
      geo.hover.setAttribute('visibility', 'visible');
      $('#readout').textContent = readoutText(x);
    });
    chart.addEventListener('pointerleave', function () {
      if (!geo || !current) return;
      geo.hover.setAttribute('visibility', 'hidden');
      var x = dayOf(current, state.date);
      $('#readout').textContent = x ? readoutText(x) : 'Your date is past the chart: see the answer above.';
    });
    var resizeTimer = null, lastW = chart.clientWidth;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () { if (current && chart.clientWidth !== lastW) { lastW = chart.clientWidth; drawChart(current); } }, 150);
    });
    $('#locForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var q = $('#locInput').value.trim();
      if (!q) return;
      setStatus('Searching…');
      var mine = ++searchSeq;
      geocode(q).then(function (list) { if (mine !== searchSeq) return; setStatus(''); showResults(list); },
        function () { if (mine === searchSeq) setStatus('Place search failed. Try again.', true); });
    });
    document.addEventListener('click', function (e) { if (!e.target.closest('#locForm')) $('#locResults').hidden = true; });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') $('#locResults').hidden = true; });
    if (navigator.geolocation) $('#findMe').addEventListener('click', findMe); else $('#findMe').hidden = true;
    run();
  });
})();
