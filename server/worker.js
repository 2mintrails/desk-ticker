/**
 * Desk Ticker server (Cloudflare Worker).
 *
 * Does the fetching the Google Sheet's script used to do, on a timer, and keeps the results in a small database:
 *   prices  every minute while the Indian or US market is open (every 20 min otherwise) — Yahoo Finance,
 *           for every symbol in Sheet1 column A; Google Finance values from the sheet are kept as a fallback
 *   env     every 10 min — HAL / Kempegowda airport reports, airports across India, air quality (IQAir, then WAQI)
 *   news    every 10 min, one section per run — India, World, Markets, US Markets
 * The sheet stays the place for what you control: the watchlist (Sheet1 column A) and the Settings tab.
 *
 * The app reads everything in one go from  /v1/all  — laid out exactly like the sheet's tabs, so the app's
 * existing checks keep working. If this server is down, the app goes back to reading the sheet directly.
 *
 * Secrets (set from GitHub): IQAIR_KEY, WAQI_KEY. Database: D1 "desk-ticker", table kv(k, v, at).
 */

// the published sheet's link lives only in the Cloudflare secret SHEET_PUB (from the GitHub secret), never in this public code
const GID = { main: '1087668592', news: '202194850', aqi: '1500091563' };
const UA = 'Mozilla/5.0 (DeskTicker personal display)';
const HOME = { lat: 12.97, lon: 77.59 };                // Bengaluru city: the server's own background jobs (air-quality station, local news)

/* ---------------- small helpers ---------------- */
const istParts = (t = Date.now()) => { const d = new Date(t + 5.5 * 3600e3); return { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() }; };
const p2 = n => String(n).padStart(2, '0');
const istStamp = (t = Date.now(), sec = true) => { const p = istParts(t); return `${p.y}-${p2(p.mo)}-${p2(p.d)} ${p2(p.h)}:${p2(p.mi)}` + (sec ? ':' + p2(p.s) : ''); };
// newest report of one IMD weather station (27 Dec 2026): IMD's open data server sends its CORS header twice, so browsers can't read it themselves.
// Only a 5-digit station number is accepted, so this can't be used to fetch anything else. Kept 5 minutes; a failure is remembered for 2.
const skyMem = new Map(), SKY_NAMES = ['cloud_cover_total', 'air_temperature', 'dewpoint_temperature', 'wind_speed', 'present_weather'];
async function imdSky(st) {
  if (!/^\d{5}$/.test(st || '')) return { features: [], error: 'bad station' };
  const m = skyMem.get(st); if (m && Date.now() < m.until) return m.v;
  let v, keep = 5;
  try {
    const id = '0-20000-0-' + st, j = await get('https://wis2box.imd.gov.in/oapi/collections/urn:wmo:md:in-imd:surface-based-observations.synop/items?wigos_station_identifier=' + id + '&sortby=-reportTime&limit=40&f=json', { json: true });
    const F = (j.features || []).map(f => f.properties || {}).filter(q => q.wigos_station_identifier === id && q.reportTime && SKY_NAMES.includes(q.name)), at = F.map(q => q.reportTime).sort().pop();
    v = { features: F.filter(q => q.reportTime === at).map(q => ({ properties: { wigos_station_identifier: id, reportTime: at, name: q.name, value: q.value ?? null, description: q.description ? String(q.description).slice(0, 160) : null } })) };
  } catch (e) { v = { features: [], error: String(e.message || e).slice(0, 120) }; keep = 2; }
  if (skyMem.size > 50) skyMem.clear(); skyMem.set(st, { v, until: Date.now() + keep * 60e3 }); return v;
}
async function get(url, opt = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, ...(opt.headers || {}) }, cf: { cacheTtl: 0 } });
  if (!res.ok) throw new Error(url.split('?')[0].slice(0, 80) + ' → HTTP ' + res.status);
  return opt.json ? res.json() : res.text();
}
function parseCSV(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
// the published sheet, read through the secret SHEET_PUB.
// What happened is kept in 'sheet_diag' for /v1/status: which link worked, and if the new one failed, why (never the link itself).
const sheetShape = v => { const t = String(v || ''); return { len: t.length, spaces: /\s/.test(t), google: /^\s*https:\/\/docs\.google\.com\/spreadsheets\/d\/e\/2PACX-/.test(t), ends: (t.trim().match(/\/[a-z]+$/) || [''])[0], query: t.includes('?') }; };
async function sheetCSV(env, gid) {
  const tries = []; if (env.SHEET_PUB) tries.push(['new', String(env.SHEET_PUB).trim().replace(/[?#].*$/, '').replace(/\/pubhtml$/, '/pub')]);   // accept the …/pubhtml form Google shows too 
  let why = '';
  for (const [src, base] of tries) {
    try {
      const rows = parseCSV(await get(`${base}?gid=${gid}&single=true&output=csv&_=${Date.now()}`));
      const symRows = rows.slice(1).filter(r => /^(INDEX|CURRENCY:|NSE|BOM|BSE|NASDAQ|NYSE)/.test(String(r[0] || '').trim())).length;
      if (rows.length >= 2 && symRows > 0) {
        const kinds = { index: 0, currency: 0, stock: 0, other: 0, blank: 0, errCells: 0 };
        rows.slice(1).forEach(r => { const k = String(r[0] || '').trim(); kinds[!k ? 'blank' : /^INDEX/.test(k) ? 'index' : /^CURRENCY:/.test(k) ? 'currency' : /^(NSE|BOM|BSE|NASDAQ|NYSE)/.test(k) ? 'stock' : 'other']++;
          kinds.errCells += r.filter(c => /^#(REF|N\/A|ERROR|VALUE|NAME)|^Loading/i.test(String(c).trim())).length; });
        try { await dbPut(env, 'sheet_diag', { src, rows: rows.length, kinds, cols: (rows[0] || []).length, ...(src === 'old' && env.SHEET_PUB ? { newFailed: why, newShape: sheetShape(env.SHEET_PUB) } : {}) }); } catch (e) {}
        return rows;
      }
      const k0 = rows.slice(1).map(r => String(r[0] || '').trim()).filter(Boolean);
      why = rows.length + ' rows x ' + ((rows[0] || []).length) + ' cols, no symbols; header: ' + (rows[0] || []).map(h => String(h).trim().slice(0, 12)).join('|').slice(0, 90) + '; col A looks like: ' + (k0[0] ? (/^\d/.test(k0[0]) ? 'numbers/dates' : /^[A-Z]{2,}/.test(k0[0]) ? 'capitals' : 'text') : 'empty');
    } catch (e) { why = String(e.message || e).replace(/2PACX-[A-Za-z0-9_-]+/g, '2PACX-…').slice(-70); }
  }
  try { await dbPut(env, 'sheet_diag', { src: 'none', failed: why || 'secret SHEET_PUB not set', shape: sheetShape(env.SHEET_PUB) }); } catch (e) {}
  throw new Error(why || 'secret SHEET_PUB not set');
}
const num = v => { const x = parseFloat(String(v ?? '').replace(/[,₹\s]/g, '')); return isFinite(x) ? x : null; };

async function dbGet(env, keys) {
  const { results } = await env.DB.prepare(`SELECT k, v, at FROM kv WHERE k IN (${keys.map(() => '?').join(',')})`).bind(...keys).all();
  const o = {}; results.forEach(r => { try { o[r.k] = { v: JSON.parse(r.v), at: r.at }; } catch (e) {} }); return o;
}
const dbPut = (env, k, v) => env.DB.prepare('INSERT INTO kv (k, v, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at')
  .bind(k, JSON.stringify(v), Date.now()).run();
async function logRun(env, job, ok, note) {
  const cur = (await dbGet(env, ['log'])).log?.v || {};
  cur[job] = { at: istStamp(), ok, note: String(note || '').slice(0, 300) };
  await dbPut(env, 'log', cur);
}

/* ---------------- prices: Yahoo Finance for every watchlist symbol ---------------- */
const YMAP = {
  'INDEXNSE:NIFTY_50': '^NSEI', 'INDEXBOM:SENSEX': '^BSESN', 'INDEXSP:.INX': '^GSPC', 'INDEXNASDAQ:.IXIC': '^IXIC', 'INDEXDJX:.DJI': '^DJI',
  'INDEXNSE:NIFTY_BANK': '^NSEBANK', 'INDEXNSE:INDIA_VIX': '^INDIAVIX', 'INDEXNSE:NIFTY_IT': '^CNXIT', 'INDEXNSE:NIFTY_AUTO': '^CNXAUTO',
  'INDEXNSE:NIFTY_PHARMA': '^CNXPHARMA', 'INDEXNSE:NIFTY_FMCG': '^CNXFMCG', 'INDEXNSE:NIFTY_METAL': '^CNXMETAL', 'INDEXNSE:NIFTY_REALTY': '^CNXREALTY',
  'INDEXNSE:NIFTY_ENERGY': '^CNXENERGY', 'INDEXNSE:NIFTY_PSU_BANK': '^CNXPSUBANK', 'INDEXNSE:NIFTY_MEDIA': '^CNXMEDIA', 'INDEXNSE:NIFTY_INFRA': '^CNXINFRA',
  'INDEXNSE:NIFTY_FIN_SERVICE': 'NIFTY_FIN_SERVICE.NS', 'INDEXNSE:NIFTY_MIDCAP_100': 'NIFTY_MIDCAP_100.NS', 'INDEXNSE:NIFTY_SMLCAP_100': '^CNXSC',
  'INDEXNSE:NIFTY_NEXT_50': '^NSMIDCP',
};
function yahooSym(g) {
  g = String(g || '').trim(); if (!g) return null;
  if (YMAP[g]) return YMAP[g];
  let m;
  if ((m = g.match(/^NSE:(.+)$/))) return m[1] + '.NS';
  if ((m = g.match(/^BOM:(.+)$/))) return m[1] + '.BO';
  if ((m = g.match(/^CURRENCY:([A-Z]{6})$/))) return m[1] + '=X';
  if ((m = g.match(/^(NASDAQ|NYSE|NYSEARCA|NYSEAMERICAN|BATS):(.+)$/))) return m[2].replace(/\./g, '-');
  return null;
}
// price history for one symbol, for the app's tap-to-open detail card (1 day, 3 months or 1 year); kept a while per symbol
const HIST = { '1d': ['5m', 2 * 60e3], '3mo': ['1d', 3 * 3600e3], '1y': ['1wk', 6 * 3600e3] };
async function hist(env, sym, range) {
  const ys = yahooSym(sym); if (!ys || !HIST[range]) return { error: 'unknown symbol or range' };
  const key = 'hist_' + range + '_' + ys.replace(/[^A-Za-z0-9^.=&-]/g, ''), c = (await dbGet(env, [key]))[key];
  if (c && Date.now() - c.at < HIST[range][1]) return c.v;
  try {
    const r = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ys) + '?range=' + range + '&interval=' + HIST[range][0], { json: true })).chart.result[0];
    const m = r.meta || {}, cl = (r.indicators.quote[0] || {}).close || [];
    const pts = (r.timestamp || []).map((t, i) => [t * 1000, cl[i]]).filter(x => x[1] != null && isFinite(x[1])).map(x => [x[0], Math.round(x[1] * 100) / 100]);
    if (pts.length < 2) throw new Error('no history');
    let prev = m.chartPreviousClose ?? m.previousClose ?? null;
    if (range === '1d') try {       // same holiday problem as the quotes: take the previous close from the daily bars
      const d = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ys) + '?range=10d&interval=1d', { json: true })).chart.result[0];
      const dc = (d.indicators.quote[0] || {}).close || [];
      prev = prevBefore((d.timestamp || []).map((t, i) => [t, dc[i]]), m.regularMarketTime, m.exchangeTimezoneName) ?? prev;
    } catch (e) {}
    const v = { sym, range, pts, prev, dayHi: m.regularMarketDayHigh ?? null, dayLo: m.regularMarketDayLow ?? null,
      hi52: m.fiftyTwoWeekHigh ?? null, lo52: m.fiftyTwoWeekLow ?? null, tz: m.exchangeTimezoneName || '' };
    await dbPut(env, key, v);
    return v;
  } catch (e) { return c ? c.v : { error: String(e.message || e) }; }
}
// Prices and previous closes come from Yahoo's DAILY closes (last 5 sessions): the latest close is today's price
// (it moves during the session), the one before it is the previous close. (Yahoo's intraday "previous close"
// fields were seen a day off, 12–14 Nov.) The three main indices also get the day's 5-minute line.
function readDaily(j) {
  const out = {};
  Object.entries(j || {}).forEach(([sym, x]) => {
    if (!x || !Array.isArray(x.close)) return;
    const c = x.close.map((v, i) => [x.timestamp[i], v]).filter(([, v]) => v != null);
    if (c.length < 2) return;
    out[sym] = { price: c[c.length - 1][1], prev: c[c.length - 2][1], at: null, bars: c };
  });
  return out;
}
// the last DAILY close from a trading day before the session that `t` (unix seconds) belongs to, by India/US exchange date.
// Yahoo's intraday chartPreviousClose / previousClose were seen a session behind after a market holiday
// (26 Nov 2026: Nifty showed 23 Nov's close, skipping 25 Nov, after the 24 Nov holiday), so the daily bars decide.
function prevBefore(bars, t, tz) {
  if (!Array.isArray(bars) || !bars.length || !t) return null;
  const day = x => new Date(x * 1000).toLocaleDateString('en-CA', { timeZone: tz || 'Asia/Kolkata' });
  const today = day(t); let pc = null;
  for (const [ts, v] of bars) if (v != null && day(ts) < today) pc = v;
  return pc;
}
async function yahooQuotes(syms) {
  const out = {}, errs = [];
  for (let i = 0; i < syms.length; i += 20) {
    const part = syms.slice(i, i + 20);
    try { Object.assign(out, readDaily(await get('https://query1.finance.yahoo.com/v8/finance/spark?symbols=' + part.map(encodeURIComponent).join(',') + '&range=5d&interval=1d', { json: true }))); }
    catch (e) { errs.push(String(e.message || e)); }
  }
  for (const s of ['^NSEI', '^BSESN', '^GSPC']) {
    if (!syms.includes(s)) continue;
    try {
      const r = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(s) + '?interval=5m&range=1d', { json: true })).chart.result[0];
      const m = r.meta || {}, ts = r.timestamp || [], cl = ((r.indicators || {}).quote || [{}])[0].close || [];
      const line = ts.map((t, k) => cl[k] == null ? '' : t + ':' + (+cl[k]).toFixed(2)).filter(Boolean).join(';');
      const o = out[s] || {};
      // price and previous close both from this intraday chart, so they always belong to the same session
      // (the 5-day daily summary sometimes lacks the latest day around midnight, which shifted the previous close back a day)
      const pc = prevBefore(o.bars, m.regularMarketTime, m.exchangeTimezoneName) ?? m.chartPreviousClose ?? m.previousClose;
      out[s] = { price: m.regularMarketPrice ?? o.price, prev: pc != null && m.regularMarketPrice != null ? pc : o.prev, at: m.regularMarketTime || null, line, hi: m.regularMarketDayHigh ?? null, lo: m.regularMarketDayLow ?? null };
    } catch (e) { errs.push(String(e.message || e)); }
  }
  // Currencies: Yahoo's DAILY FX closes can be bad prints (30 Nov 2026: EUR/INR "closed" at 98.78, below anything it traded at
  // that day, so the app showed ▲ ₹1.78 while the euro had fallen). Use 15-minute prices instead: now = the latest one,
  // yesterday = the last one before midnight (India time).
  await Promise.all(syms.filter(s => /=X$/.test(s)).map(async s => {
    try {
      const r = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(s) + '?range=5d&interval=15m', { json: true })).chart.result[0];
      const ts = r.timestamp || [], cl = ((r.indicators || {}).quote || [{}])[0].close || [];
      const bars = ts.map((t, k) => [t, cl[k]]).filter(([, v]) => v != null && isFinite(v));
      if (bars.length < 2) return;
      const [tLast, vLast] = bars[bars.length - 1], pc = prevBefore(bars, tLast, 'Asia/Kolkata');
      if (pc == null) return;
      out[s] = { price: (r.meta && r.meta.regularMarketPrice) ?? vLast, prev: pc, at: tLast };
    } catch (e) { errs.push(s + ': ' + String(e.message || e)); }
  }));
  Object.values(out).forEach(x => delete x.bars);   // only needed above
  return { out, errs };
}
function marketWindow(t = Date.now()) {          // a busy time for prices: Indian session or US session (India time)
  const p = istParts(t), m = p.h * 60 + p.mi, wd = p.wd;
  const india = wd >= 1 && wd <= 5 && m >= 9 * 60 && m <= 16 * 60;
  const us = (wd >= 1 && wd <= 5 && m >= 18 * 60 + 45) || (wd >= 2 && wd <= 6 && m <= 3 * 60);
  return india || us;
}
async function jobPrices(env) {
  let all = [];
  try { all = await sheetCSV(env, GID.main); } catch (e) {}
  if (all.length < 1) all = [['Symbol', 'Price', 'Change', 'ChangePct']];
  const cfg = await getCfg(env), have = new Set(all.slice(1).map(r => String(r[0] || '').trim()));
  [...cfg.watch.in, ...cfg.watch.large, ...cfg.watch.us].forEach(x => { if (!have.has(x.sym)) { all.push([x.sym, '', '', '']); have.add(x.sym); } });
  const syms = [...new Set(all.slice(1).map(r => yahooSym(r[0])).filter(Boolean))];
  const { out: Y, errs } = await yahooQuotes(syms);
  let used = 0, kept = 0, dbg = '';
  all.slice(1).forEach(r => {
    const y = Y[yahooSym(r[0])]; if (!y) return;
    const g = num(r[1]), gc = num(r[2]);
    const prev = y.prev ?? (g != null && gc != null && g - gc > 0 ? g - gc : null);
    if (prev == null) return;
    if (String(r[0]).trim() === 'INDEXNSE:NIFTY_50') dbg = ` · Nifty: Google ${g} (${gc}), Yahoo ${y.price} prev ${y.prev}`;
    y.prev = prev;
    if (g != null && Math.abs(y.price - g) / g > 0.08) { kept++; return; }      // too far from Google's value: keep Google's
    while (r.length < 6) r.push('');
    const ch = y.price - prev;
    r[1] = y.price.toFixed(2); r[2] = ch.toFixed(2); r[3] = (ch / prev * 100).toFixed(2);
    while (r.length < 25) r.push(''); r[23] = 'yahoo'; r[24] = String(y.at || '');
    if (!num(r[4]) && y.hi52) r[4] = String(y.hi52);
    if (!num(r[5]) && y.lo52) r[5] = String(y.lo52);
    used++;
  });
  const idx = [['Index', 'Price', 'Prev close', 'Quote time', 'Day line', 'Day high', 'Day low']];
  [['INDEXNSE:NIFTY_50', '^NSEI'], ['INDEXBOM:SENSEX', '^BSESN'], ['INDEXSP:.INX', '^GSPC']].forEach(([g, s]) => {
    const y = Y[s]; if (y && y.prev != null && all.some(r => String(r[0]).trim() === g)) idx.push([g, String(y.price), String(y.prev), String(y.at || ''), y.line, String(y.hi ?? ''), String(y.lo ?? '')]);
  });
  await dbPut(env, 'sheet1', all);
  // keep each day's gold (24K per gram) and silver (per kg) rate, so longer trends are possible later
  try {
    const rate = v => num(String(v || '').split('(')[0]);
    const hist = (await dbGet(env, ['metal_hist'])).metal_hist?.v || {};
    let changed = false;
    all.slice(1, 10).forEach(r => { const d = Date.parse(r[8]), g = rate(r[9]), sv = rate(r[15]);
      if (d && g && sv) { const k = new Date(d + 6 * 3600e3).toISOString().slice(0, 10); if (!hist[k] || hist[k].gold !== g || hist[k].silver !== sv) { hist[k] = { gold: g, silver: sv }; changed = true; } } });
    if (changed) { const keys = Object.keys(hist).sort(); keys.slice(0, Math.max(0, keys.length - 800)).forEach(k => delete hist[k]); await dbPut(env, 'metal_hist', hist); }
  } catch (e) {}
  if (idx.length > 1) await dbPut(env, 'idx', idx);
  return `${used} from Yahoo, ${kept} kept from Google (too far apart), ${syms.length} asked` + dbg + (errs.length ? ' · ' + errs.join(' | ') : '');
}

/* ---------------- env: airport weather, air quality, settings ---------------- */
function interp(x, from, to) { for (let i = 1; i < from.length; i++) if (x <= from[i]) return to[i - 1] + (x - from[i - 1]) * (to[i] - to[i - 1]) / (from[i] - from[i - 1]); return to[to.length - 1]; }
const US_IDX = [0, 50, 100, 150, 200, 300, 400, 500], US_PM25 = [0, 12, 35.4, 55.4, 150.4, 250.4, 350.4, 500.4], US_PM10 = [0, 54, 154, 254, 354, 424, 504, 604];
const IN_IDX = [0, 50, 100, 200, 300, 400, 500], IN_PM25 = [0, 30, 60, 90, 120, 250, 380], IN_PM10 = [0, 50, 100, 250, 350, 430, 510];
const kmBetween = (a, b, c, d) => { const R = Math.PI / 180, x = Math.sin((c - a) * R / 2) ** 2 + Math.cos(a * R) * Math.cos(c * R) * Math.sin((d - b) * R / 2) ** 2; return 12742 * Math.asin(Math.sqrt(x)); };
async function aqiIQAir(env, home) {
  if (!env.IQAIR_KEY) return null;
  const r = await get(`https://api.airvisual.com/v2/nearest_city?lat=${home.lat}&lon=${home.lon}&key=${env.IQAIR_KEY}`, { json: true });
  if (r.status !== 'success') return null;
  const p = r.data.current.pollution, t = Date.parse(p.ts);
  if (!t || Date.now() - t > 3 * 3600e3) return null;
  const pm10 = p.mainus === 'p1';
  const aqi = Math.round(interp(interp(p.aqius, US_IDX, pm10 ? US_PM10 : US_PM25), pm10 ? IN_PM10 : IN_PM25, IN_IDX));
  const q = istParts(t);
  return [String(aqi), r.data.city + ' (IQAir)', `${p2(q.d)}-${p2(q.mo)}-${q.y} ${p2(q.h)}:${p2(q.mi)}:00`, pm10 ? 'PM10' : 'PM2.5', String(Math.round(p.aqius))];   // [4] = the US AQI itself
}
async function aqiWAQI(env, home) {
  if (!env.WAQI_KEY) return null;
  const T = env.WAQI_KEY, box = [home.lat - .12, home.lon - .12, home.lat + .12, home.lon + .12].join(',');
  const list = await get(`https://api.waqi.info/v2/map/bounds?latlng=${box}&networks=all&token=${T}`, { json: true });
  const near = (list.status === 'ok' ? list.data : []).filter(x => kmBetween(home.lat, home.lon, x.lat, x.lon) <= 25)
    .sort((a, b) => kmBetween(home.lat, home.lon, a.lat, a.lon) - kmBetween(home.lat, home.lon, b.lat, b.lon));
  for (const st of near.slice(0, 5)) {
    const r = await get(`https://api.waqi.info/feed/@${st.uid}/?token=${T}`, { json: true }).catch(() => null);
    const d = r?.data, iq = d?.iaqi || {};
    if (r?.status !== 'ok' || !(iq.pm25 || iq.pm10)) continue;
    const t = Date.parse(d.time?.iso || ''); if (!t || Date.now() - t > 3 * 3600e3) continue;
    const sub = {};
    if (iq.pm25) sub['PM2.5'] = interp(interp(iq.pm25.v, US_IDX, US_PM25), IN_PM25, IN_IDX);
    if (iq.pm10) sub['PM10'] = interp(interp(iq.pm10.v, US_IDX, US_PM10), IN_PM10, IN_IDX);
    const top = Object.entries(sub).sort((a, b) => b[1] - a[1])[0];
    const us = Math.round(Math.max(iq.pm25 ? iq.pm25.v : 0, iq.pm10 ? iq.pm10.v : 0));   // WAQI's sub-indices are already on the US scale
    const name = String(d.city?.name || '').split(',')[0].replace(/\s*-\s*(KSPCB|CPCB|IITM)\s*$/i, '').trim();
    const m = String(d.time?.s || '').match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2}:\d{2}:\d{2})/);
    return [String(Math.round(top[1])), name, m ? `${m[3]}-${m[2]}-${m[1]} ${m[4]}` : String(d.time?.s || ''), top[0], String(us)];
  }
  return null;
}
async function jobEnv(env) {
  const notes = [], prev = (await dbGet(env, ['env'])).env?.v || {}, o = { ...prev };
  const set = (await getCfg(env)).settings || {};                 // home location from the shared settings
  const home = { lat: num(set['Home lat']) ?? HOME.lat, lon: num(set['Home lon']) ?? HOME.lon };
  try {
    const t = await get('https://aviationweather.gov/api/data/metar?ids=VOBG,VOBL&hours=4&format=raw');
    const lines = t.split('\n').map(l => l.trim()).filter(l => /^(METAR |SPECI )?(VOBG|VOBL) \d{6}Z/.test(l)).map(l => /^(METAR|SPECI) /.test(l) ? l : 'METAR ' + l);
    if (lines.length) o.metar = lines.slice(0, 20);
  } catch (e) { notes.push('metar: ' + e.message); }
  try {
    const now = Date.now() / 1000, j = await get('https://aviationweather.gov/api/data/metar?bbox=5,67,37,98&format=json', { json: true });
    const list = j.filter(m => m && m.rawOb && m.lat != null && m.lon != null && now - (m.obsTime || 0) < 6 * 3600)
      .map(m => [m.icaoId, String(m.lat), String(m.lon), String(m.name || '').split(',')[0], (/^(METAR|SPECI) /.test(m.rawOb) ? '' : 'METAR ') + m.rawOb]);
    if (list.length) o.airports = list.slice(0, 399);
  } catch (e) { notes.push('airports: ' + e.message); }
  try { const a = (await aqiIQAir(env, home).catch(e => { notes.push('iqair: ' + e.message); return null; })) || await aqiWAQI(env, home); if (a) o.aqi = a; else notes.push('aqi: no fresh reading'); }   // a[4] = the US AQI as the source gave it
  catch (e) { notes.push('aqi: ' + e.message); }
  await dbPut(env, 'env', o);
  return `metar ${o.metar?.length || 0}, airports ${o.airports?.length || 0}, aqi ${o.aqi ? o.aqi[0] + ' ' + o.aqi[1] : '—'}` + (notes.length ? ' · ' + notes.join(' | ') : '');
}

/* ---------------- news ---------------- */
const GN = q => 'https://news.google.com/rss/search?q=' + encodeURIComponent(q + ' when:1d') + '&hl=en-IN&gl=IN&ceid=IN:en';
const GNUS = q => 'https://news.google.com/rss/search?q=' + encodeURIComponent(q + ' when:1d') + '&hl=en-US&gl=US&ceid=US:en';
// Google News doesn't answer Cloudflare's servers, so the server reads papers' own feeds.
const FEEDS = {
  India: [['https://indianexpress.com/section/india/feed/', 'Indian Express'], ['https://www.hindustantimes.com/feeds/rss/india-news/rssfeed.xml', 'Hindustan Times'],
    ['https://feeds.feedburner.com/ndtvnews-india-news', 'NDTV'], ['https://timesofindia.indiatimes.com/rssfeeds/-2128936835.cms', 'Times of India'],
    ['https://www.indiatoday.in/rss/1206514', 'India Today'], ['https://theprint.in/category/india/feed/', 'ThePrint'],
    ['https://www.news18.com/commonfeeds/v1/eng/rss/india.xml', 'News18'], ['https://www.livemint.com/rss/news', 'Mint']],
  Markets: [['https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', 'ET Markets'], ['https://www.livemint.com/rss/markets', 'Mint'],
    ['https://www.business-standard.com/rss/markets-106.rss', 'Business Standard'], ['https://www.moneycontrol.com/rss/marketreports.xml', 'Moneycontrol'],
    ['https://www.financialexpress.com/market/feed/', 'Financial Express'], ['https://www.hindustantimes.com/feeds/rss/business/rssfeed.xml', 'Hindustan Times'],
    ['https://www.businesstoday.in/rss/markets', 'Business Today'], ['https://www.thehindubusinessline.com/markets/stock-markets/feeder/default.rss', 'BusinessLine']],
  MarketsMore: [['https://economictimes.indiatimes.com/markets/stocks/rssfeeds/2146842.cms', 'ET Markets'], ['https://www.cnbctv18.com/commonfeeds/v1/cne/rss/market.xml', 'CNBC-TV18'],
    ['https://www.moneycontrol.com/rss/MCtopnews.xml', 'Moneycontrol'], ['https://www.moneycontrol.com/rss/buzzingstocks.xml', 'Moneycontrol'],
    ['https://www.business-standard.com/rss/markets-news-10601.rss', 'Business Standard'], ['https://www.livemint.com/rss/companies', 'Mint'],
    ['https://www.thehindubusinessline.com/markets/feeder/default.rss', 'BusinessLine'], ['https://www.ndtvprofit.com/stfeed/markets', 'NDTV Profit'],
    ['https://www.businesstoday.in/rssfeeds/?id=225346', 'Business Today'], ['https://www.thehindu.com/business/feeder/default.rss', 'The Hindu'],
    ['https://www.thehindubusinessline.com/companies/feeder/default.rss', 'BusinessLine'], ['https://www.thehindubusinessline.com/economy/feeder/default.rss', 'BusinessLine'],
    ['https://www.thehindubusinessline.com/news/feeder/default.rss', 'BusinessLine']],
  USMarkets: [['https://www.cnbc.com/id/20910258/device/rss/rss.html', 'CNBC'], ['https://feeds.content.dowjones.io/public/rss/mw_topstories', 'MarketWatch'],
    ['https://feeds.content.dowjones.io/public/rss/mw_marketpulse', 'MarketWatch'], ['https://finance.yahoo.com/news/rssindex', 'Yahoo Finance'],
    ['https://www.nasdaq.com/feed/rssoutbound?category=Markets', 'Nasdaq'], ['https://www.investing.com/rss/news_25.rss', 'Investing.com'],
    ['https://www.cnbc.com/id/15839069/device/rss/rss.html', 'CNBC'], ['https://www.cnbc.com/id/10001147/device/rss/rss.html', 'CNBC'], ['https://seekingalpha.com/market_currents.xml', 'Seeking Alpha'],
    ['https://feeds.content.dowjones.io/public/rss/RSSMarketsMain', 'WSJ'], ['https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness', 'WSJ'],
    ['https://markets.businessinsider.com/rss/news', 'Business Insider'], ['https://rss.nytimes.com/services/xml/rss/nyt/Business.xml', 'New York Times']],
  World: [['https://www.theguardian.com/world/rss', 'The Guardian'], ['https://www.cnbc.com/id/100727362/device/rss/rss.html', 'CNBC'],
    ['https://rss.dw.com/rdf/rss-en-world', 'DW'], ['https://feeds.npr.org/1004/rss.xml', 'NPR'], ['https://feeds.skynews.com/feeds/rss/world.xml', 'Sky News'],
    ['https://www.france24.com/en/rss', 'France 24'], ['https://www.hindustantimes.com/feeds/rss/world-news/rssfeed.xml', 'Hindustan Times'],
    ['https://timesofindia.indiatimes.com/rssfeeds/296589292.cms', 'Times of India'],
    ['https://rss.nytimes.com/services/xml/rss/nyt/World.xml', 'New York Times'], ['https://www.theguardian.com/business/rss', 'The Guardian']],
};
const BLOCK = ['The Hindu', 'BBC', 'Al Jazeera', 'NDTV Sports'];
const KEEP = 10, MAX_PER_SOURCE = 2, MAX_AGE_H = 12;
const MARKET_WORDS = /\b(sensex|nifty|nse|bse|stock|stocks|shares?|stock markets?|share market|equity|equities|ipo|rupee|rbi|sebi|fii|fiis|dii|q[1-4]|quarterly|profit|revenue|earnings|dividend|bonus|buyback|bond|bonds|yield|gold|silver|crude|inflation|gdp|mutual funds?|sip|smallcap|midcap|largecap|brokerage|target price|f&o|futures|nasdaq|dow|s&p|wall street|dalal street|investors?|valuation|market cap|promoters?)\b/i;
// US market news must be about the US: a clearly American term always passes; a headline about another country's market is dropped
const US_STRONG = /\b(wall street|s&p ?500|s&p|nasdaq|dow jones|the dow|dow|nyse|federal reserve|the fed|fed|fomc|powell|treasury|treasuries)\b/i;        // the US market itself
const US_JUNK = /earnings call transcript|james bond|\bquiz\b|\bhoroscope\b/i;
const US_ABBR = /\b(U\.S\.|US|USA|American?)\b/;
const FOREIGN = /\b(asia|asian|asia-pacific|europe|european|japan|japanese|nikkei|topix|china|chinese|hong kong|hang seng|shanghai|shenzhen|india|indian|sensex|nifty|ftse|dax|cac ?40|stoxx|kospi|korea|korean|asx|australia|australian|tsx|canada|canadian|toronto|britain|british|uk|london|germany|german|france|french|italy|italian|spain|spanish|ibex|brazil|bovespa|mexico|argentina|chile|colombia|peru|taiwan|taiex|singapore|saudi|tadawul|dubai|abu dhabi|uae|qatar|kuwait|bahrain|oman|egypt|israel|tel aviv|turkey|bist|russia|moex|south africa|nigeria|morocco|indonesia|jakarta|idx|philippines|psei|thailand|vietnam|malaysia|pakistan|karachi|sri lanka|colombo|bangladesh|poland|wig\w*|sweden|omx\w*|norway|oslo|denmark|finland|netherlands|aex|belgium|bel ?20|portugal|psi|greece|athens|swiss|switzerland|smi|austria|new zealand|nzx\w*|emerging markets?|euro ?zone|ecb|boj|pboc|rbi|boe|yen|yuan|rupee|sterling|at close of trade)\b/i;
const US_WORDS = /\b(wall street|s&p|nasdaq|dow|nyse|stocks?|shares?|equities|earnings|fed|federal reserve|powell|treasury|treasuries|yields?|bonds|bond (?:yields?|market|prices)|ipo|rally|selloff|sell-off|futures|dollar|inflation|cpi|jobs report|payrolls|recession|tariffs?|nvidia|apple|microsoft|amazon|alphabet|google|meta|tesla|broadcom|berkshire|jpmorgan|investors?|market cap|valuation|guidance|outlook|chipmakers?|tech stocks)\b/i;
const decode = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;|&#x27;|&#8217;/g, "'")
  .replace(/&quot;|&#8220;|&#8221;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#8211;|&#8212;/g, '-').replace(/&nbsp;/g, ' ')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/\s+/g, ' ').trim();
const tag = (x, t) => { const m = x.match(new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>', 'i')); return m ? m[1] : ''; };
function isEnglish(t) {
  const letters = t.replace(/[^\p{L}]/gu, ''); if (!letters.length) return false;
  if (t.replace(/[^A-Za-z]/g, '').length / letters.length < 0.9) return false;
  if (/[äöüßéèêàçñ]/i.test(t) && !/\b(the|and|of|to|in|for|on|with|is|are)\b/i.test(t)) return false;
  const w = t.toLowerCase().split(/[^a-z']+/).filter(Boolean);
  const en = w.filter(x => /^(the|a|an|and|of|to|in|for|on|with|is|are|was|as|at|by|from|after|over|says|new|will|has|have|its|his|her|their|into|amid|why|how|what|who|india|indian|us|uk|pm|govt)$/.test(x)).length;
  const foreign = w.filter(x => /^(der|die|das|und|nicht|mit|für|ist|le|la|les|des|et|est|pour|el|los|las|y|con|para|del|una|het|een|van)$/.test(x)).length;
  return foreign <= en;
}
function isNews(t, anyLang) {
  if ((!anyLang && !isEnglish(t)) || t.split(/\s+/).length < 6) return false;
  if (/^(video|watch|photos?|gallery|in pics|quiz|podcast|listen|opinion)\b/i.test(t)) return false;
  if (/\b(live (results|updates|blog|coverage|score)|election results|results 20\d\d|20\d\d .*results$|as it happened|highlights)\b/i.test(t)) return false;
  if (/\blive\s*:|\blive$|^live\b|\bLIVE\b/.test(t)) return false;
  if (/^(latest|top|breaking) (news|headlines)\b/i.test(t)) return false;
  if (/^(newstrack|explained|explainer|analysis|editorial|column|interview|watch|recap|in numbers)\s*[:|]/i.test(t)) return false;
  if (/\b(vacanc(y|ies)|recruitment|admit card|apply online|apply now|answer key|syllabus|sarkari|job alert)\b/i.test(t)) return false;
  if (/\b(special|quiz|horoscope|rashifal|lucky (number|colour)|wishes|greetings|images|messages)\s*:/i.test(t)) return false;
  return true;
}
// Bing News search as a feed, last 24 hours (2 Jan 2027: Google News began refusing servers with HTTP 503, which emptied the local news of every city abroad).
// Its times are Los Angeles time labelled GMT (checked on 15 stories against the papers' own feeds), so they are put right here; its links hide the paper's address in &url=
const bingNews = (q, lang, cc) => 'https://www.bing.com/news/search?q=' + encodeURIComponent(q) + '&format=rss&setlang=' + lang + '&cc=' + cc + '&qft=interval%3d%227%22';
const laShift = t => { const d = new Date(t); return t - Date.parse(d.toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).replace(' ', 'T') + 'Z'); };
const bingFix = (it, x) => { const s = decode((it.match(/<News:Source>([\s\S]*?)<\/News:Source>/i) || [])[1] || '').replace(/\s+(on|via) MSN$/i, '').trim(), u = (x.link.match(/[?&]url=([^&]+)/) || [])[1]; let link = x.link; try { if (u) link = decodeURIComponent(u); } catch (e) {} return { ...x, source: s || x.source, link, t: x.t ? Math.min(Date.now(), x.t + laShift(x.t)) : 0 }; };
async function readFeed(url, src, anyLang) {
  try {
    const bing = url.startsWith('https://www.bing.com/news/'), xml = await get(url);
    return (xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || []).map(it => {
      let title = decode(tag(it, 'title')), source = src;
      if (!source) { const k = title.lastIndexOf(' - '); if (k > 20) { source = title.slice(k + 3); title = title.slice(0, k); } }
      if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3));
      title = title.replace(/\s*\|\s*Latest News.*$/i, '');
      const x = { title, source, link: decode(tag(it, 'link')), t: Date.parse(decode(tag(it, 'pubDate'))) || 0, ...(anyLang ? { desc: decode(tag(it, 'description')).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 260) } : {}) };
      return bing ? bingFix(it, x) : x;
    }).filter(x => x.title && isNews(x.title, anyLang) && !BLOCK.some(b => (x.source || '').toLowerCase().startsWith(b.toLowerCase())));
  } catch (e) { return []; }
}
const STOP = new Set(('a an the of to in on for at by with and or is are was were be as from after over into its his her their this that says said amid new news ' +
  'का के की में से को पर है हैं ने और भी एक लिए तो हुआ हुई गया गई किया कर करने रहा रही रहे था थी थे यह वह इस उस जा जो कि नहीं बाद साथ दौरान तक अब न्यूज़ news: अलीगढ़').split(' '));
const words = t => new Set(t.toLowerCase().replace(/[^a-z0-9\u0900-\u097F ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !STOP.has(w)));
const sameStory = (a, b) => { let n = 0; a.forEach(w => { if (b.has(w)) n++; }); return n >= 3 && n / Math.min(a.size, b.size) >= 0.5; };
function pickTop(items, o = {}) {
  const KEEP_N = o.keep || KEEP, PER = o.per || MAX_PER_SOURCE;
  const cutoff = Date.now() - (o.ageH || MAX_AGE_H) * 3600e3, seen = new Set(), per = {}, out = [], kept = [];
  items.filter(x => !x.t || x.t === 1 || x.t > cutoff).sort((a, b) => b.t - a.t).forEach(x => {
    const key = x.title.toLowerCase().replace(/[^a-z0-9\u0900-\u097F]/g, '').slice(0, 50), ws = words(x.title);
    if (seen.has(key) || out.length >= KEEP_N || (per[x.source] || 0) >= PER || (o.skip && o.skip(x)) || kept.some(k => sameStory(k, ws))) return;
    seen.add(key); kept.push(ws); per[x.source] = (per[x.source] || 0) + 1;
    out.push({ text: x.source ? x.title + ' - ' + x.source : x.title, link: /^https?:\/\//.test(x.link) ? x.link : '', ...(x.t > 1e12 ? { at: x.t } : {}), ...(x.sym ? { sym: x.sym, tick: x.tick } : {}), ...(x.desc ? { desc: x.desc, src: x.source } : {}) });
  });
  return out;
}
async function jobNews(env, section) {
  const lists = await Promise.all(FEEDS[section].map(([u, s]) => readFeed(u, s))), items = lists.flat();
  const perFeed = lists.map((l, i) => FEEDS[section][i][1] + ' ' + l.length).join(', ');
  let filt = section === 'Markets' ? items.filter(x => MARKET_WORDS.test(x.title)) : items;
  if (section === 'USMarkets') {
    const mine = (((await getCfg(env)).watch || {}).us || []).filter(x => !/^INDEX/.test(x.sym)).map(x => stockMatcher(x));   // a headline naming one of your US stocks always counts
    filt = items.filter(x => { const t = x.title; if (US_JUNK.test(t)) return false;
      if (/\bGAAP EPS\b|\bbeats? by \$|\bmisses by \$/i.test(t) && !mine.some(f => f(t))) return false;   // one-line results of companies you don't follow
      if (US_STRONG.test(t) || US_ABBR.test(t)) return true;          // about the US market: keep, even if another country is mentioned
      if (FOREIGN.test(t)) return false;                                // another country's market: drop, even if a US company is named
      return mine.some(f => f(t)) || US_WORDS.test(t); });
  }
  const top = pickTop(filt);
  if (!top.length) throw new Error('no headlines from any ' + section + ' feed (kept the last list)');
  await dbPut(env, 'news_' + section, top);
  return top.length + ' headlines (' + perFeed + ') · newest: ' + top[0].text.slice(0, 70);
}

/* ---------------- local news: the city nearest the home location ---------------- */
const IE_CITY = c => ['https://indianexpress.com/section/cities/' + c + '/feed/', 'Indian Express'];
const HT_CITY = c => ['https://www.hindustantimes.com/feeds/rss/cities/' + c + '-news/rssfeed.xml', 'Hindustan Times'];
const CITIES = [
  ['Bengaluru', 12.97, 77.59, [IE_CITY('bangalore'), HT_CITY('bengaluru'), ['https://www.news18.com/commonfeeds/v1/eng/rss/bengaluru-news.xml', 'News18']]],
  ['Mumbai', 19.08, 72.88, [IE_CITY('mumbai'), HT_CITY('mumbai')]],
  ['Delhi', 28.61, 77.21, [IE_CITY('delhi'), HT_CITY('delhi')]],
  ['Gurugram', 28.46, 77.03, [HT_CITY('gurugram'), IE_CITY('delhi')]],
  ['Noida', 28.54, 77.39, [HT_CITY('noida'), IE_CITY('delhi')]],
  ['Pune', 18.52, 73.86, [IE_CITY('pune'), HT_CITY('pune')]],
  ['Chennai', 13.08, 80.27, [IE_CITY('chennai'), HT_CITY('chennai')]],
  ['Hyderabad', 17.39, 78.49, [IE_CITY('hyderabad'), HT_CITY('hyderabad')]],
  ['Kolkata', 22.57, 88.36, [IE_CITY('kolkata'), HT_CITY('kolkata')]],
  ['Ahmedabad', 23.02, 72.57, [IE_CITY('ahmedabad'), HT_CITY('ahmedabad')]],
  ['Lucknow', 26.85, 80.95, [IE_CITY('lucknow'), HT_CITY('lucknow')]],
  ['Chandigarh', 30.73, 76.78, [IE_CITY('chandigarh'), HT_CITY('chandigarh')]],
  ['Jaipur', 26.91, 75.79, [IE_CITY('jaipur'), HT_CITY('jaipur')]],
  ['Patna', 25.59, 85.14, [HT_CITY('patna')]], ['Bhopal', 23.26, 77.41, [HT_CITY('bhopal')]], ['Indore', 22.72, 75.86, [HT_CITY('indore')]],
  ['Ranchi', 23.34, 85.31, [HT_CITY('ranchi')]], ['Dehradun', 30.32, 78.03, [HT_CITY('dehradun')]],
];
const kmFlat = (a, b, c, d) => { const R = Math.PI / 180, x = (d - b) * R * Math.cos((a + c) / 2 * R), y = (c - a) * R; return Math.sqrt(x * x + y * y) * 6371; };
const reEsc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// which local news fits a spot: a city with its own feeds within 60 km, else headlines that name the given city
const CITY_WIDE = [['https://indianexpress.com/section/cities/feed/', 'Indian Express'], ['https://www.hindustantimes.com/feeds/rss/cities/rssfeed.xml', 'Hindustan Times'],
  ['https://www.hindustantimes.com/feeds/rss/cities/others/rssfeed.xml', 'Hindustan Times'], ['https://timesofindia.indiatimes.com/rssfeeds/-2128936835.cms', 'Times of India']];
function localPlan(lat, lon, cityName) {
  const byDist = CITIES.map(c => [kmFlat(lat, lon, c[1], c[2]), c]).sort((a, b) => a[0] - b[0]);
  if (byDist[0][0] <= 60) return { city: byDist[0][1][0], feeds: byDist[0][1][3], match: null };
  const name = String(cityName || '').trim();
  if (!/^[A-Za-z][A-Za-z .'-]{2,39}$/.test(name)) return null;
  const feeds = [...byDist.slice(0, 3).flatMap(x => x[1][3]), ...CITY_WIDE, ...FEEDS.India].filter((f, i, a) => a.findIndex(g => g[0] === f[0]) === i);
  // plus the Hindi papers' own city feeds (small cities' local news is mostly in Hindi): Amar Ujala by city, Live Hindustan by state and city
  const slug = name.toLowerCase().replace(/[^a-z]+/g, '-').replace(/^-|-$/g, '');
  return { city: name, feeds, slug, match: new RegExp('(?<![A-Za-z])' + reEsc(name) + '(?![A-Za-z])', 'i') };
}
const PAPERS_ABROAD = { AE: [['https://www.khaleejtimes.com/api/v1/collections/uae.rss', 'Khaleej Times'], ['https://gulfnews.com/stories.rss?collection=uae', 'Gulf News'],
  ['https://www.thenationalnews.com/arc/outboundfeeds/rss/category/news/uae/?outputType=xml', 'The National']] };
async function localNews(plan, env) {
  if (plan.abroad) {   // outside India: Google News for that country, in its language (Munich → Germany, German, "München"), translated to English
    const a = plan.abroad, q = encodeURIComponent((a.ed ? a.local : plan.city) + ' when:1d');
    const url = a.ed ? 'https://news.google.com/rss/search?q=' + q + '&hl=' + a.lang + '&gl=' + a.cc + '&ceid=' + a.cc + ':' + a.lang
      : 'https://news.google.com/rss/search?q=' + q + '&hl=en-US&gl=US&ceid=US:en';                 // no edition in its language: English news naming the city
    const B = a.ed ? bingNews(a.local, a.lang, a.cc) : bingNews(plan.city, 'en', 'US'), own = PAPERS_ABROAD[a.cc] || [];
    const lists = await Promise.all([readFeed(url, '', true), readFeed(B, '', true), ...own.map(([u, s]) => readFeed(u, s, true))]);
    const found = lists.flat().filter(x => !/live (departures|arrivals)|flight (status|tracker)|weather forecast|wetter(vorhersage)?\b|horoscope|horoskop/i.test(x.title) && !/flightradar|flightaware/i.test(x.source || ''));   // listings, not news
    let top;
    if (own.length) {   // the country's own papers too: stories that name the city first, then the rest of the country
      const nm = new RegExp('(?<![A-Za-z])' + reEsc(plan.city) + '(?![A-Za-z])', 'i'); top = pickTop(found.filter(x => nm.test(x.title)), { keep: 8, per: 3, ageH: 24 });
      if (top.length < 8) { const have = new Set(top.map(x => x.text.toLowerCase().slice(0, 40))); top = top.concat(pickTop(found.filter(x => !nm.test(x.title)), { keep: 8 - top.length, per: 3, ageH: 24 }).filter(x => !have.has(x.text.toLowerCase().slice(0, 40)))); }
    } else top = pickTop(found, { keep: 8, per: 2, ageH: 24 });
    if (env && a.lang !== 'en') top = await toEnglish(env, top, a.lang);
    else top = top.map(({ desc, src, ...x }) => x);
    return { top, note: 'Google ' + lists[0].length + ', Bing ' + lists[1].length + (own.length ? ', papers ' + lists.slice(2).map(l => l.length).join('+') : '') + ' (' + a.cc + '/' + a.lang + ')' + (top.trNote ? '; translated: ' + top.trNote : '') };
  }
  const lists = await Promise.all(plan.feeds.map(([u, s]) => readFeed(u, s)));
  const items = plan.match ? lists.flat().filter(x => plan.match.test(x.title)) : lists.flat();
  const read = lists.reduce((n, l) => n + l.length, 0);
  if (!plan.slug) return { top: pickTop(items, { keep: 8, per: 7, ageH: 24 }), note: plan.feeds.length + ' feeds, ' + read + ' read' };
  // a city without its own feed: the Hindi papers' city news comes first, then other stories that name it, from the last day only
  const found = (await Promise.all((await cityFeeds(env, plan.slug)).map(([u, s]) => readFeed(u, s, true)))).flat();
  let top = pickTop(found, { keep: 8, per: 3, ageH: 24 });   // newest first, at most 3 from one paper
  if (top.length < 8) { const have = new Set(top.map(x => x.text.toLowerCase().slice(0, 40)));
    top = top.concat(pickTop(items, { keep: 8 - top.length, per: 3, ageH: 24 }).filter(x => !have.has(x.text.toLowerCase().slice(0, 40)))); }
  if (env) top = await toEnglish(env, top);
  return { top, note: plan.feeds.length + ' feeds + Hindi city papers, ' + read + ' read, ' + found.length + ' from city papers, ' + items.length + ' name ' + plan.city + (top.trNote ? '; translated: ' + top.trNote : '') };
}
// which Live Hindustan state section has this city: tried once, then remembered for a week
const LH_STATES = ['uttar-pradesh', 'bihar', 'uttarakhand', 'jharkhand', 'madhya-pradesh', 'rajasthan', 'haryana', 'delhi', 'himachal-pradesh', 'punjab', 'chhattisgarh'];
async function cityFeeds(env, slug) {
  // Google News in Hindi for the city, last day: Jagran, Dainik Bhaskar, Navbharat Live, refreshed all day (Amar Ujala's city RSS lags ~5 h and
  // Live Hindustan dropped some city feeds, e.g. HTTP 410 for Aligarh; Shivam 10 Dec). No source name: each item's paper comes from its title.
  const out = [['https://www.amarujala.com/rss/' + slug + '.xml', 'Amar Ujala'],
    ['https://news.google.com/rss/search?q=' + encodeURIComponent(slug.replace(/-/g, ' ')) + '+when:1d&hl=hi&gl=IN&ceid=IN:hi', ''], [bingNews(slug.replace(/-/g, ' '), 'hi', 'IN'), '']];
  if (!env) return out;
  const key = 'lhstate2_' + slug.replace(/-/g, ''), c = (await dbGet(env, [key]))[key];
  let st = c && Date.now() - c.at < 7 * 864e5 ? c.v.state : undefined;
  if (st === undefined) {
    const tries = await Promise.all(LH_STATES.map(async x => (await readFeed('https://api.livehindustan.com/feeds/rss/' + x + '/' + slug + '/rssfeed.xml', 'Live Hindustan', true)).length ? x : ''));
    st = tries.find(Boolean) || ''; await dbPut(env, key, { state: st });
  }
  if (st) out.push(['https://api.livehindustan.com/feeds/rss/' + st + '/' + slug + '/rssfeed.xml', 'Live Hindustan']);
  return out;
}
// Hindi (Devanagari) headlines are translated to plain English: first by the AI (clear 10-20 word headlines), and anything it
// misses goes through Google Translate (literal but readable), so a headline only stays in Hindi when both fail.
// Each headline is matched by its number, so one bad item no longer throws away the whole batch (26 Nov 2026: all 8 Aligarh items stayed Hindi).
const isHi = t => /[ऀ-ॿ]/.test(t);
async function gTranslate(t, sl = 'hi') {
  const r = await fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + sl + '&tl=en&dt=t&q=' + encodeURIComponent(t), { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error('translate HTTP ' + r.status);
  const j = await r.json(); return (j[0] || []).map(x => x[0]).join('').trim();
}
async function myMemory(t, sl = 'hi') {   // free, no key: MyMemory (used when the AI is out of its daily allowance and Google refuses Cloudflare)
  const r = await fetch('https://api.mymemory.translated.net/get?langpair=' + sl + '|en&q=' + encodeURIComponent(t.slice(0, 480)));
  if (!r.ok) throw new Error('mymemory HTTP ' + r.status);
  const j = await r.json(); const out = String(j.responseData?.translatedText || '').trim();
  if (/MYMEMORY WARNING|QUERY LENGTH/i.test(out)) throw new Error('mymemory limit'); return out;
}
const trKey = t => 'tr_' + [...t].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7).toString(36) + '_' + t.length;
const LANG_NAME = { hi: 'Hindi', de: 'German', fr: 'French', es: 'Spanish', it: 'Italian', nl: 'Dutch', pt: 'Portuguese', ja: 'Japanese' };
async function toEnglish(env, top, lang = 'hi') {   // lang 'hi': only Devanagari headlines; any other language: every headline
  const LN = LANG_NAME[lang] || lang, isSrc = t => lang === 'hi' ? isHi(t) : true;
  const idx = top.map((x, i) => isSrc(x.text) ? i : -1).filter(i => i >= 0);
  const done = new Map(), note = [];
  const clean = i => top[i].text.replace(/ - [^-]+$/, '');
  const fresh = new Map();                                    // translated now: saved so the same headline is never paid for twice
  if (idx.length && env.DB) try { const c = await dbGet(env, idx.map(i => trKey(clean(i))));
    idx.forEach(i => { const h = c[trKey(clean(i))]; if (h && h.v && h.v.en) done.set(i, h.v.en); }); if (done.size) note.push('cached ' + done.size); } catch (e) {}
  const todo = idx.filter(i => !done.has(i));
  if (todo.length && env.AI) try {
    const list = todo.map((i, k) => (k + 1) + '. HEADLINE: ' + clean(i) + (top[i].desc ? '\n   SUMMARY: ' + String(top[i].desc).slice(0, 300) : '')).join('\n');
    const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { messages: [
      { role: 'system', content: 'You turn ' + LN + ' local news into clear English headlines. You are faithful: you never add facts that are not in the headline or summary.' },
      { role: 'user', content: 'For each numbered item, write ONE clear English headline (10 to 20 words) that tells a reader what actually happened, who was involved and where, using the ' + LN + ' headline and its summary. ' +
        'Do not shorten it into fragments like "Buses prepared for fog"; write it so it makes sense on its own, e.g. "Roadways adds extra checks and fog lights on buses as dense fog season begins in Aligarh". ' +
        'Keep names and places. Do not start with the city name. Reply with one line per item in the form  N|English headline  and nothing else.\n\n' + list }], max_tokens: 1500, temperature: 0.1 });
    const txt = typeof r.response === 'string' ? r.response : JSON.stringify(r.response || '');
    for (const line of txt.split('\n')) { const m = line.match(/^\s*\**\s*(\d+)\s*[|.):-]\s*(.+)$/); if (!m) continue;
      const k = +m[1] - 1, t = m[2].trim().replace(/^["'*]+|["'*]+$/g, '');
      if (todo[k] != null && t.split(/\s+/).length >= 6 && !isHi(t) && t !== clean(todo[k])) { done.set(todo[k], t); fresh.set(todo[k], t); } }
    note.push('AI ' + fresh.size + '/' + todo.length);
  } catch (e) { note.push('AI failed: ' + String(e.message || e).slice(0, 80)); }
  const rest = idx.filter(i => !done.has(i));
  if (rest.length) { let ok = 0, err = '';
    await Promise.all(rest.map(async i => { for (const [name, fn] of [['Google', gTranslate], ['MyMemory', myMemory]]) try {
        const t = await fn(clean(i), lang); if (t && !isHi(t) && t !== clean(i)) { done.set(i, t); fresh.set(i, t); ok++; return; } } catch (e) { err = name + ': ' + String(e.message || e).slice(0, 50); } }));
    note.push('fallback ' + ok + '/' + rest.length + (err ? ' (' + err + ')' : '')); }
  if (env.DB) await Promise.all([...fresh].map(([i, t]) => dbPut(env, trKey(clean(i)), { en: t }).catch(() => {})));
  done.forEach((t, i) => { top[i] = { ...top[i], text: t + ((top[i].text.match(/ - [^-]+$/) || [''])[0]), hi: top[i].text }; });   // keep the ' - Paper' credit
  const out = top.map(({ desc, src, ...x }) => x); out.trNote = note.join(', ');
  return out;
}
async function jobLocal(env) {
  const set = (await getCfg(env)).settings || {};
  const plan = localPlan(num(set['Home lat']) ?? HOME.lat, num(set['Home lon']) ?? HOME.lon, set['Home city'] || String(set['Home name'] || '').split(',')[0]);
  if (!plan) { await dbPut(env, 'news_Local', { city: '', items: [] }); return 'home is not near a city with a local feed, and no home city is saved'; }
  const { top, note } = await localNews(plan, env);
  if (!top.length && !plan.match) throw new Error('no ' + plan.city + ' headlines (' + note + ')');
  await dbPut(env, 'news_Local', { city: plan.city, items: top });       // nothing naming a smaller city: the slide hides itself
  return plan.city + ': ' + top.length + ' headlines (' + note + ')' + (top[0] ? ' · newest: ' + top[0].text.slice(0, 70) : '');
}
// local news for where a device is right now (when it is away from home); kept for 15 minutes per city
// A city away from the Indian cities above: which country? Open-Meteo's free city lookup (the one the app's Fixed city uses), nearest match
// to the screen's position, remembered for 30 days. Only runs when a screen is set to that city (Shivam 10 Dec).
const NEWS_ED = { DE: 'de', AT: 'de', CH: 'de', FR: 'fr', BE: 'fr', ES: 'es', MX: 'es', AR: 'es', IT: 'it', NL: 'nl', PT: 'pt', BR: 'pt', JP: 'ja',
  US: 'en', GB: 'en', IE: 'en', CA: 'en', AU: 'en', NZ: 'en', SG: 'en', AE: 'en', ZA: 'en', MY: 'en', PH: 'en', PK: 'en', NG: 'en', KE: 'en' };
// the lookup fails now and then: up to three tries
const geoFind = async (name, lang) => { let err; for (let k = 0; k < 3; k++) try { return (await get('https://geocoding-api.open-meteo.com/v1/search?count=5&language=' + lang + '&name=' + encodeURIComponent(name), { json: true })).results || []; } catch (e) { err = e; await new Promise(r => setTimeout(r, 400)); } throw err; };
async function cityPlace(env, name, lat, lon) {
  const key = 'place1_' + name.toLowerCase().replace(/[^a-z]/g, ''), c = (await dbGet(env, [key]))[key];
  if (c && Date.now() - c.at < 30 * 864e5) return c.v;
  const near = r => (r || []).sort((a, b) => Math.hypot(a.latitude - lat, a.longitude - lon) - Math.hypot(b.latitude - lat, b.longitude - lon))[0];
  const best = near(await geoFind(name, 'en'));
  if (!best || Math.hypot(best.latitude - lat, best.longitude - lon) > 1.5) return null;          // not the place the screen is at
  const cc = best.country_code || '', lang = NEWS_ED[cc] || 'en';
  let local = best.name;
  if (lang !== 'en') try { const l = await geoFind(name, lang);
    local = (l.find(r => r.id === best.id) || best).name; } catch (e) {}
  const v = { cc, lang: NEWS_ED[cc] ? lang : 'en', local, ed: !!NEWS_ED[cc] };
  await dbPut(env, key, v); return v;
}
async function localHere(env, lat, lon, cityName) {
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return { city: '', items: [] };
  let plan = localPlan(lat, lon, cityName); if (!plan) return { city: '', items: [] };
  if (plan.slug) try { const pl = await cityPlace(env, plan.city, lat, lon); if (pl && pl.cc && pl.cc !== 'IN') plan = { city: plan.city, abroad: pl }; }
    catch (e) { if (lat < 6 || lat > 37.6 || lon < 68 || lon > 97.5) plan = { city: plan.city, abroad: lat > 22.6 && lat < 26.3 && lon > 51.4 && lon < 56.5 ? { cc: 'AE', lang: 'en', local: plan.city, ed: true } : { cc: '', lang: 'en', local: plan.city, ed: false } }; }      // the lookup is down: still not an Indian city
  const key = 'local11_' + plan.city.toLowerCase().replace(/[^a-z]/g, ''), c = (await dbGet(env, [key]))[key];
  if (c && Date.now() - c.at < 15 * 60e3) return { ...c.v, at: c.at };
  const { top } = await localNews(plan, env);
  if (!top.length && c && c.v.items.length && Date.now() - c.at < 6 * 3600e3) return { ...c.v, at: c.at };   // feeds failed: keep the last list for a while
  const v = { city: plan.city, ...(plan.abroad ? { cc: plan.abroad.cc || '?' } : {}), items: top.map(i => ({ t: i.text, u: i.link, at: i.at })), ...(top.trNote ? { tr: top.trNote } : {}) };
  await dbPut(env, key, v);
  return { ...v, at: Date.now() };
}

/* ---------------- headline relevance: does this tell an investor something new about the company? (Shivam 8 Dec) ---------------- */
// items: [{ t: headline, d: summary, co: [company names] }] → [{ keep: bool, why: '1–4 words' }] (null where the model gave no answer)
async function judgeHeadlines(env, items, dbg) {
  const outv = items.map(() => null);
  for (let i = 0; i < items.length; i += 15) {
    const batch = items.slice(i, i + 15);
    const list = batch.map((x, k) => `${k + 1}. [${(x.co || []).join(', ')}] ${x.t}${x.d && x.d.toLowerCase() !== x.t.toLowerCase() ? ' — ' + String(x.d).slice(0, 260) : ''}`).join('\n');
    const prompt = `You filter news for a long-term investor's stock ticker. For each headline, decide if it tells an investor something NEW and SPECIFIC about the named company: results or guidance, orders/contracts won or lost, deals, acquisitions or stake changes, fund-raising, management changes, regulatory or legal action, broker rating or target changes, dividends/buybacks/splits, capacity/plant/product news, or sector/policy news that clearly and directly affects that company. A named broker's or analyst firm's rating, target or upside/downside view on the company is always KEEP.\nDROP: price-move recaps without a company-specific reason, passing mentions inside market wraps or lists, news mainly about a different company (if the named company is only the customer, client or counterparty of another company's order, deal or news, DROP), opinion/tips/'stocks to buy'/technical chart patterns, consumer offers and discounts, generic sector commentary, quizzes, careers or personal finance, and anything vague. When unsure, DROP.\nAnswer ONLY with lines "n|KEEP|reason" or "n|DROP|reason" where reason is 1–4 words (e.g. "quarterly results", "order win", "broker downgrade", "price recap", "passing mention").\n\n${list}`;
    let r = null;
    for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
      try { r = await env.AI.run(model, { messages: [{ role: 'system', content: 'You judge news relevance strictly and briefly.' }, { role: 'user', content: prompt }], max_tokens: 900, temperature: 0 }); break; } catch (e) { if (dbg) dbg.push('error ' + model.split('/').pop() + ': ' + String(e.message || e).slice(0, 120)); }
    }
    const resp = typeof r?.response === 'string' ? r.response : JSON.stringify(r?.response ?? r ?? null); if (dbg) dbg.push(resp.slice(0, 400));
    for (const line of resp.split('\n')) { const m = line.replace(/[*`]/g, '').match(/^\s*(\d+)\s*[.)]?\s*(?:\d+\s*)?[|:\-–]\s*(KEEP|DROP)\s*[|:\-–]\s*([^|]+?)\s*(?:\|.*)?$/i); /* '3|KEEP|x', '3. 3|KEEP|x', '3. |KEEP|x' */ let n = +(m?.[1] || 0); if (n > batch.length && n - i >= 1 && n - i <= batch.length) n -= i;   /* some answers keep counting across batches (16, 17…) */
      if (m && batch[n - 1]) outv[i + n - 1] = { keep: m[2].toUpperCase() === 'KEEP', why: m[3].trim().slice(0, 40) }; }
  }
  return outv;
}

/* ---------------- watchlist news: business headlines that name a stock in the Indian watchlist ---------------- */
const WATCH_FEEDS = [...FEEDS.Markets,
  ['https://economictimes.indiatimes.com/markets/stocks/news/rssfeeds/2146842.cms', 'Economic Times'], ['https://economictimes.indiatimes.com/news/company/rssfeeds/2143429.cms', 'Economic Times'],
  ['https://economictimes.indiatimes.com/industry/rssfeeds/13352306.cms', 'Economic Times'],
  ['https://www.livemint.com/rss/companies', 'Mint'], ['https://www.business-standard.com/rss/companies-101.rss', 'Business Standard'],
  ['https://www.moneycontrol.com/rss/business.xml', 'Moneycontrol'], ['https://www.moneycontrol.com/rss/buzzingstocks.xml', 'Moneycontrol'],
  ['https://www.financialexpress.com/industry/feed/', 'Financial Express'], ['https://www.financialexpress.com/business/feed/', 'Financial Express'],
  ['https://indianexpress.com/section/business/feed/', 'Indian Express'], ['https://www.cnbctv18.com/commonfeeds/v1/cne/rss/market.xml', 'CNBC-TV18'],
  ['https://www.cnbctv18.com/commonfeeds/v1/cne/rss/business.xml', 'CNBC-TV18'], ['https://www.news18.com/commonfeeds/v1/eng/rss/business.xml', 'News18'],
  ['https://www.thehindubusinessline.com/companies/feeder/default.rss', 'BusinessLine'], ['https://www.thehindubusinessline.com/news/feeder/default.rss', 'BusinessLine'],
  ['https://www.businesstoday.in/rssfeeds/?id=225346', 'Business Today'], ['https://www.thehindu.com/business/feeder/default.rss', 'The Hindu']];
// other names the papers use (the stock's own name and ticker are always tried too)
const ALIAS = { 'NSE:SBIN': ['SBI', 'State Bank of India'], 'NSE:KOTAKBANK': ['Kotak Mahindra Bank', 'Kotak Bank'], 'NSE:AXISBANK': ['Axis Bank'], 'NSE:BAJAJ-AUTO': ['Bajaj Auto'], 'NSE:MARUTI': ['Maruti Suzuki', 'Maruti'],
  'NSE:HCLTECH': ['HCL Tech', 'HCLTech'], 'NSE:TECHM': ['Tech Mahindra'], 'NSE:LTIM': ['LTIMindtree'], 'NSE:ULTRACEMCO': ['UltraTech'], 'NSE:NESTLEIND': ['Nestle India'], 'NSE:ADANIENT': ['Adani Enterprises'], 'NSE:ADANIPORTS': ['Adani Ports'],
  'NSE:HDFCLIFE': ['HDFC Life'], 'NSE:SBILIFE': ['SBI Life'], 'NSE:EICHERMOT': ['Eicher Motors', 'Royal Enfield'], 'NSE:HEROMOTOCO': ['Hero MotoCorp'], 'NSE:APOLLOHOSP': ['Apollo Hospitals'], 'NSE:DIVISLAB': ["Divi's", 'Divis Labs'],
  'NSE:UNOMINDA': ['Uno Minda'], 'NSE:KALYANKJIL': ['Kalyan Jewellers'], 'NSE:LALPATHLAB': ['Dr Lal PathLabs', 'Lal PathLabs'], 'NSE:GODREJPROP': ['Godrej Properties'], 'NSE:KAYNES': ['Kaynes Technology', 'Kaynes'],
  'NSE:PREMIERENE': ['Premier Energies'], 'NSE:BHARATFORG': ['Bharat Forge'], 'NSE:DMART': ['Avenue Supermarts', 'DMart'], 'NSE:MAZDOCK': ['Mazagon Dock'], 'NSE:COCHINSHIP': ['Cochin Shipyard'], 'NSE:PFC': ['Power Finance Corporation'],
  'NSE:IRFC': ['Indian Railway Finance'], 'NSE:HAL': ['Hindustan Aeronautics'], 'NSE:BDL': ['Bharat Dynamics'], 'NSE:WAAREEENER': ['Waaree Energies', 'Waaree'], 'NSE:KPITTECH': ['KPIT Technologies', 'KPIT'],
  'NSE:M&M': ['M&M', 'Mahindra'], 'NSE:LT': ['L&T', 'Larsen'], 'NSE:HINDUNILVR': ['HUL'], 'NSE:INDIGO': ['InterGlobe'], 'NSE:DRREDDY': ['Dr Reddy', 'Dr. Reddy'],
  'NSE:SONACOMS': ['Sona Comstar', 'Sona BLW'], 'NSE:RECLTD': ['REC Ltd', 'REC Limited'], 'NSE:BHARTIARTL': ['Airtel'], 'NSE:VBL': ['Varun Beverages'], 'NSE:POLYMED': ['Polymed'],
  'NSE:RELIANCE': ['RIL', 'Reliance Industries', 'Reliance Jio', 'Reliance Retail'], 'NSE:SUNPHARMA': ['Sun Pharmaceutical'], 'NSE:HDFCBANK': ['HDFC Bank'], 'NSE:ABREL': ['Birla Estates'],
  'NSE:TMCV': ['Tata Motors'], 'NSE:ETERNAL': ['Zomato', 'Blinkit'], 'NSE:BEL': ['Bharat Electronics'], 'NSE:RECLTD': ['REC Ltd', 'REC Limited', 'Rural Electrification'], 'NSE:TATACONSUM': ['Tata Consumer'], 'NSE:INOXINDIA': ['INOX India', 'Inox India'] };
// sector news for the detail pop-up (27 Nov 2026): a headline about a stock's sector counts for it even when it doesn't name the
// company (e.g. defence-ministry capex news for a defence stock). A general reference list of well-known stocks per sector
// (only the stocks in your watchlist are ever used), and the words that mark that sector's news.
const SECTORS = {
  Defence: { re: /\bdefen[cs]e (ministry|minister|budget|capex|spending|procurement|exports?|production|stocks|sector|orders?|deals?|acquisitions?|corridor|manufacturing|psus?)\b|\bdefence acquisition council\b|\bDAC (clears|approves|nod)\b|\bRajnath\b|\bRaksha Mantri\b|\bmilitary (modernisation|modernization|hardware)\b|\bOperation Sindoor\b/i, syms: ['NSE:ASTRAMICRO', 'NSE:BDL', 'NSE:BEL', 'NSE:BEML', 'NSE:COCHINSHIP', 'NSE:DATAPATTNS', 'NSE:GRSE', 'NSE:HAL', 'NSE:MAZDOCK', 'NSE:PARAS', 'NSE:SOLARINDS'] },
  'Power finance': { re: /\bpower (sector|ministry|minister|demand|tariffs?|stocks|transmission|financ\w*)\b|\belectricity demand\b|\bpeak (power )?demand\b|\bdiscoms?\b|\bNBFCs?\b|\bPFC\b/i, syms: ['NSE:HUDCO', 'NSE:IREDA', 'NSE:PFC', 'NSE:RECLTD'] },
  Power: { re: /\bpower (sector|ministry|minister|demand|tariffs?|stocks|transmission|generation)\b|\belectricity demand\b|\bpeak (power )?demand\b|\bdiscoms?\b|\bthermal power\b/i, syms: ['NSE:ADANIGREEN', 'NSE:ADANIPOWER', 'NSE:CESC', 'NSE:JSWENERGY', 'NSE:NHPC', 'NSE:NTPC', 'NSE:POWERGRID', 'NSE:SJVN', 'NSE:TATAPOWER', 'NSE:TORNTPOWER'] },
  Solar: { re: /\bsolar\b|\brenewable(s| energy)\b|\bALMM\b|\bgreen hydrogen\b|\bclean energy\b/i, syms: ['NSE:ADANIGREEN', 'NSE:BORORENEW', 'NSE:INOXWIND', 'NSE:NTPCGREEN', 'NSE:PREMIERENE', 'NSE:SUZLON', 'NSE:TATAPOWER', 'NSE:WAAREEENER'] },
  IT: { re: /\bIT (stocks|sector|services|companies|firms|index|shares|majors|hiring|spending)\b|\bNifty IT\b|\bH-?1B\b|\btech services\b|\bIT outsourcing\b/, syms: ['NSE:COFORGE', 'NSE:HCLTECH', 'NSE:INFY', 'NSE:KPITTECH', 'NSE:LTIM', 'NSE:MPHASIS', 'NSE:OFSS', 'NSE:PERSISTENT', 'NSE:TATAELXSI', 'NSE:TCS', 'NSE:TECHM', 'NSE:WIPRO'] },
  Banks: { re: /\bbank(ing)? (stocks|sector|shares|index)\b|\bNifty Bank\b|\bPSU banks\b|\bprivate banks\b|\bcredit growth\b|\bdeposit growth\b|\brepo rate\b|\bRBI (policy|rate|MPC)\b|\bMPC\b/i, syms: ['NSE:AUBANK', 'NSE:AXISBANK', 'NSE:BANKBARODA', 'NSE:CANBK', 'NSE:FEDERALBNK', 'NSE:HDFCBANK', 'NSE:ICICIBANK', 'NSE:IDFCFIRSTB', 'NSE:INDUSINDBK', 'NSE:KOTAKBANK', 'NSE:PNB', 'NSE:SBIN', 'NSE:UNIONBANK', 'NSE:YESBANK'] },
  NBFC: { re: /\bNBFCs?\b|\bconsumer (loans|credit|lending)\b|\bunsecured (loans|lending)\b|\brepo rate\b|\bRBI (policy|rate|MPC)\b/i, syms: ['NSE:BAJAJFINSV', 'NSE:BAJFINANCE', 'NSE:CHOLAFIN', 'NSE:JIOFIN', 'NSE:LICHSGFIN', 'NSE:MANAPPURAM', 'NSE:MUTHOOTFIN', 'NSE:POONAWALLA', 'NSE:SBICARD', 'NSE:SHRIRAMFIN'] },
  Auto: { re: /\bauto (sales|stocks|sector|industry|makers?|demand|index)\b|\bNifty Auto\b|\b(passenger vehicle|PV|two-wheeler|tractor|car|EV|electric vehicle) (sales|demand|makers?|registrations?|policy|subsidy)\b|\bSIAM\b|\bFADA\b/i, syms: ['NSE:ASHOKLEY', 'NSE:BAJAJ-AUTO', 'NSE:BHARATFORG', 'NSE:BOSCHLTD', 'NSE:EICHERMOT', 'NSE:EXIDEIND', 'NSE:HEROMOTOCO', 'NSE:HYUNDAI', 'NSE:M&M', 'NSE:MARUTI', 'NSE:MOTHERSON', 'NSE:SONACOMS', 'NSE:TMCV', 'NSE:TMPV', 'NSE:TVSMOTOR', 'NSE:UNOMINDA'] },
  Telecom: { re: /\btelecom\b|\btariff hikes?\b|\bTRAI\b|\bspectrum\b|\bsatcom\b/i, syms: ['NSE:BHARTIARTL', 'NSE:BHARTIHEXA', 'NSE:IDEA', 'NSE:INDUSTOWER', 'NSE:TATACOMM'] },
  Pharma: { re: /\bpharma(ceutical)?s?\b|\bUS ?FDA\b|\bdrug (prices|pricing|tariffs?|exports?|makers?)\b|\bgeneric drugs?\b|\bNifty Pharma\b/i, syms: ['NSE:ALKEM', 'NSE:AUROPHARMA', 'NSE:BIOCON', 'NSE:CIPLA', 'NSE:DIVISLAB', 'NSE:DRREDDY', 'NSE:GLENMARK', 'NSE:IPCALAB', 'NSE:LUPIN', 'NSE:MANKIND', 'NSE:SUNPHARMA', 'NSE:TORNTPHARM', 'NSE:ZYDUSLIFE'] },
  Healthcare: { re: /\bhospitals?\b|\bhealthcare (sector|stocks)\b|\bmedical tourism\b|\bhealth insurance\b/i, syms: ['NSE:APOLLOHOSP', 'NSE:FORTIS', 'NSE:KIMS', 'NSE:MAXHEALTH', 'NSE:MEDANTA', 'NSE:NH', 'NSE:STARHEALTH'] },
  'Medical devices': { re: /\bmedical devices?\b|\bmedtech\b|\bmed-tech\b/i, syms: ['NSE:LALPATHLAB', 'NSE:METROPOLIS', 'NSE:POLYMED', 'NSE:SYRMA', 'NSE:TRIVENI'] },
  FMCG: { re: /\bFMCG\b|\bconsumer (staples|goods|demand|spending)\b|\brural (demand|consumption)\b|\bGST (cut|rate|rates)\b/i, syms: ['NSE:BRITANNIA', 'NSE:COLPAL', 'NSE:DABUR', 'NSE:EMAMILTD', 'NSE:GODREJCP', 'NSE:HINDUNILVR', 'NSE:ITC', 'NSE:MARICO', 'NSE:NESTLEIND', 'NSE:PATANJALI', 'NSE:TATACONSUM', 'NSE:UBL', 'NSE:UNITDSPR', 'NSE:VBL'] },
  Jewellery: { re: /\bjewell?ery\b|\bgold demand\b|\bwedding season\b/i, syms: ['NSE:KALYANKJIL', 'NSE:PNGJL', 'NSE:RAJESHEXPO', 'NSE:SENCO', 'NSE:THANGAMAYL', 'NSE:TITAN'] },
  'Oil & gas': { re: /\bcrude( oil)?\b|\boil prices?\b|\brefining margins?\b|\bOPEC\b|\bwindfall tax\b|\bRussian oil\b/i, syms: ['NSE:BPCL', 'NSE:GAIL', 'NSE:HINDPETRO', 'NSE:IGL', 'NSE:IOC', 'NSE:MGL', 'NSE:OIL', 'NSE:ONGC', 'NSE:PETRONET', 'NSE:RELIANCE'] },
  Infrastructure: { re: /\binfrastructure (spending|projects?|push|capex)\b|\bgovernment capex\b|\bpublic capex\b|\bcapital goods\b|\border inflows?\b/i, syms: ['NSE:ABB', 'NSE:BHEL', 'NSE:CGPOWER', 'NSE:CUMMINSIND', 'NSE:IRB', 'NSE:IRCON', 'NSE:KAYNES', 'NSE:KEC', 'NSE:LT', 'NSE:NCC', 'NSE:RVNL', 'NSE:SIEMENS', 'NSE:THERMAX'] },
  Steel: { re: /\bsteel (prices|demand|imports|duty|sector|stocks|makers?|output)\b|\bmetal stocks\b|\bNifty Metal\b|\biron ore\b|\bsafeguard duty\b/i, syms: ['NSE:APLAPOLLO', 'NSE:HINDALCO', 'NSE:HINDZINC', 'NSE:JINDALSTEL', 'NSE:JSWSTEEL', 'NSE:NATIONALUM', 'NSE:NMDC', 'NSE:SAIL', 'NSE:TATASTEEL', 'NSE:VEDL'] },
  Aviation: { re: /\baviation\b|\bairlines?\b|\bair traffic\b|\bATF\b|\bDGCA\b|\bjet fuel\b|\bdomestic flyers\b/i, syms: ['NSE:GMRAIRPORT', 'NSE:INDIGO', 'NSE:SPICEJET'] },
  Cement: { re: /\bcement\b/i, syms: ['NSE:ACC', 'NSE:AMBUJACEM', 'NSE:DALBHARAT', 'NSE:GRASIM', 'NSE:JKCEMENT', 'NSE:RAMCOCEM', 'NSE:SHREECEM', 'NSE:ULTRACEMCO'] },
  'Real estate': { re: /\breal estate\b|\brealty\b|\bhousing (sales|demand|prices)\b|\bhome sales\b/i, syms: ['NSE:ABREL', 'NSE:BRIGADE', 'NSE:DLF', 'NSE:GODREJPROP', 'NSE:LODHA', 'NSE:OBEROIRLTY', 'NSE:PHOENIXLTD', 'NSE:PRESTIGE', 'NSE:SOBHA'] },
  'Quick commerce': { re: /\bquick commerce\b|\bq-?commerce\b|\bfood delivery\b|\bSwiggy\b/i, syms: ['NSE:DMART', 'NSE:ETERNAL', 'NSE:NYKAA', 'NSE:SWIGGY'] },
  // US
  Chips: { re: /\b(chip|chips|chipmakers?|semiconductors?|foundr(y|ies)|AI chips?|GPUs?|wafer|export controls?|CHIPS Act)\b/i, syms: ['NASDAQ:AMAT', 'NASDAQ:AMD', 'NASDAQ:ARM', 'NASDAQ:ASML', 'NASDAQ:AVGO', 'NASDAQ:INTC', 'NASDAQ:LRCX', 'NASDAQ:MRVL', 'NASDAQ:MU', 'NASDAQ:NVDA', 'NASDAQ:QCOM', 'NYSE:TSM'] },
  'AI & cloud': { re: /\bcloud (computing|spending|revenue|growth|business)\b|\bAI (spending|capex|investment|infrastructure|data cent(er|re)s?|bubble|boom|stocks|trade)\b|\bhyperscalers?\b|\bdata cent(er|re)s?\b/i, syms: ['NASDAQ:AMZN', 'NASDAQ:AVGO', 'NASDAQ:GOOGL', 'NASDAQ:META', 'NASDAQ:MSFT', 'NASDAQ:NVDA', 'NASDAQ:PLTR', 'NYSE:IBM', 'NYSE:ORCL', 'NYSE:SNOW'] },
  Software: { re: /\bsoftware (stocks|companies|spending|sector)\b|\bSaaS\b|\benterprise software\b|\bAI agents?\b/i, syms: ['NASDAQ:ADBE', 'NASDAQ:CRWD', 'NASDAQ:DDOG', 'NASDAQ:INTU', 'NASDAQ:MSFT', 'NASDAQ:PANW', 'NASDAQ:WDAY', 'NYSE:CRM', 'NYSE:NOW', 'NYSE:SAP'] },
  'Big Tech': { re: /\bbig tech\b|\bmagnificent seven\b|\bmag(nificent)? ?7\b|\bantitrust\b|\bapp stores?\b|\bDigital Markets Act\b|\btech (giants|stocks|selloff|rally)\b/i, syms: ['NASDAQ:AAPL', 'NASDAQ:AMZN', 'NASDAQ:GOOGL', 'NASDAQ:META', 'NASDAQ:MSFT', 'NASDAQ:NVDA', 'NASDAQ:TSLA'] },
  Streaming: { re: /\bstreaming (wars|subscribers|services?|giants?|prices?)\b|\bbox office\b|\bHollywood\b/i, syms: ['NASDAQ:NFLX', 'NASDAQ:ROKU', 'NASDAQ:WBD', 'NYSE:DIS', 'NYSE:SPOT'] },
  Smartphones: { re: /\bsmartphones?\b|\bphone (sales|shipments|market)\b/i, syms: ['NASDAQ:AAPL', 'NASDAQ:QCOM', 'NYSE:SONY'] },
  'E-commerce': { re: /\be-?commerce\b|\bonline (shopping|sales|retail|spending)\b|\bholiday (shopping|retail sales|spending)\b|\b(Black Friday|Cyber Monday) (online )?(sales|spending|shoppers|traffic)\b/i, syms: ['NASDAQ:AMZN', 'NASDAQ:COST', 'NASDAQ:EBAY', 'NASDAQ:MELI', 'NASDAQ:PDD', 'NYSE:BABA', 'NYSE:SHOP', 'NYSE:WMT'] },
};
// headlines that only mention a stock on the way (market wraps, lists, tips) don't count as news about it (27 Nov 2026)
const NOISE = /\b(stocks? to (watch|buy|sell)|top (gainers|losers)|(gainers|losers) (today|list)|buzzing stocks?|stocks? in (news|focus|spotlight)|shares? in focus|(stock )?market (live|wrap|highlights|today|closing|opening)|(sensex|nifty|dow|nasdaq|s&p 500)[^|]{0,50}\b(today|live|updates?|highlights|closing bell|opening bell)\b|stock picks?|buy or sell|trade setup|technical picks?|top picks?|pre-?market|hot stocks|most active|stocks? that|these \d+ stocks|\d+ stocks (to|that|for|under)|stocks under ₹|multibagger|penny stocks?|f&o ban|bulk deals?|block deals?|mutual funds? (bought|sold|added)|smallcase|portfolio of|earnings call transcript|\bGAAP EPS\b|stock ideas?|is [^?]{0,40}(stock )?a buy\b|should you buy|(sale|deals?) 20\d\d|sale: |at ₹[\d,]+,|(motley fool|zacks rank))\b/i;
const SECTOR_OF = {}; Object.entries(SECTORS).forEach(([n, x]) => x.syms.forEach(sym => (SECTOR_OF[sym] = SECTOR_OF[sym] || []).push(n)));
// other companies that share a name: their headlines are not about this stock (IndiGo the airline vs Indigo Paints, 7 Dec 2026)
const NOT_ABOUT = { 'NSE:RELIANCE': /Reliance (Power|Infra|Infrastructure|Capital|Home|Communications|Naval|General)/i,
  'NSE:M&M': /Mahindra (Finance|Lifespace|Holidays|Logistics)|Tech Mahindra|Kotak Mahindra/i, 'NSE:INDIGO': /Indigo\s*Paints|INDIGOPNTS/i };
function stockMatcher(x) {
  const names = new Set([x.name, ...(ALIAS[x.sym] || [])]);
  const short = x.name.replace(/\s+(Ltd\.?|Limited|Company|Corporation|Corp\.?|Industries|Inc\.?)$/i, '').trim();
  if (short.length >= 4) names.add(short);
  // shorter forms headlines use (17 Dec 2026): drop trailing generic words one at a time ("Balrampur Chini Mills" → "Balrampur Chini",
  // "Max Healthcare Institute" → "Max Healthcare"); a form is used only while it still has at least two words, so it never shrinks to a
  // lone common word like "Tata" or "Coal"
  let w = short.split(/\s+/);
  while (w.length > 2 && /^(Mills|Institute|Holdings|Services|Platforms|Enterprises|Industries|Company|Corporation|Corp\.?|Ltd\.?|Limited|Inc\.?|of|&|and)$/i.test(w[w.length - 1])) { w = w.slice(0, -1); if (w.length >= 2 && !/^(of|&|and)$/i.test(w[w.length - 1])) names.add(w.join(' ')); }
  const parts = [...names].filter(n => n && n.length >= 3).map(n => /^[A-Z&]{2,5}$/.test(n) ? null : reEsc(n)).filter(Boolean);
  const caps = [...names, x.tick].filter(n => n && /^[A-Z&]{3,12}$/.test(n) || /^[A-Z]&[A-Z]$/.test(n || '')).map(reEsc);   // tickers and initials: exact capitals only
  const B = '(?<![A-Za-z0-9&])', E = '(?![A-Za-z0-9&])';
  const a = parts.length ? new RegExp(B + '(' + parts.join('|') + ')' + E, 'i') : null, b = caps.length ? new RegExp(B + '(' + caps.join('|') + ')' + E) : null;
  const not = NOT_ABOUT[x.sym] || null;
  return t => (!not || !not.test(t)) && ((a && a.test(t)) || (b && b.test(t)));
}
/* ---------------- gold & silver: why the price moved, and any analyst view, from news headlines ---------------- */
const BULLION_FEEDS = [['https://economictimes.indiatimes.com/markets/commodities/rssfeeds/1808152121.cms', 'Economic Times'],
  ['https://www.livemint.com/rss/markets', 'Mint'], ['https://www.business-standard.com/rss/markets-106.rss', 'Business Standard'],
  ['https://www.financialexpress.com/market/commodities/feed/', 'Financial Express'], ['https://www.investing.com/rss/news_11.rss', 'Investing.com'],
  ['https://www.moneycontrol.com/rss/business.xml', 'Moneycontrol'], ['https://www.cnbctv18.com/commonfeeds/v1/cne/rss/market.xml', 'CNBC-TV18'],
  ['https://www.goodreturns.in/rss/personal-finance-fb.xml', 'GoodReturns'], ['https://www.hindustantimes.com/feeds/rss/business/rssfeed.xml', 'Hindustan Times'],
  ['https://indianexpress.com/section/business/feed/', 'Indian Express'], ['https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms', 'Economic Times']];
const METAL_RE = { gold: /\bgold\b/i, silver: /\bsilver\b/i };
// headlines about tech/AI companies only borrow the word ("the new gold rush") unless they are plainly about the metal's price
const METAL_OFFTOPIC = /\b(nvidia|apple|microsoft|google|alphabet|amazon|meta|tesla|openai|anthropic|jensen huang|ceo|chip|chips|semiconductor|\bai\b|artificial intelligence|smartphone|iphone|crypto|bitcoin)\b/i;
const METAL_PRICE_TALK = /\b(gold|silver) (price|prices|rate|rates|futures)\b|\b(mcx|comex|bullion)\b|per 10 ?g|per kg|\/oz|an ounce/i;
// real reasons gold and silver move; a "why" line must name at least one of them
const METAL_DRIVERS = /\b(dollar|greenback|usd|rupee|fed|federal reserve|rate|rates|yield|yields|inflation|cpi|safe[- ]haven|haven|geopolitic|war|conflict|tension|tensions|central bank|central banks|rbi|pboc|demand|buying|selling|profit[- ]taking|festive|festival|wedding|jewell?ery|diwali|dhanteras|akshaya|etf|etfs|tariff|tariffs|trade|import duty|duty|industrial|solar|supply|economy|economic|recession|jobs|payroll|stocks|equities|risk|uncertainty|stimulus|debt|budget|crude|oil|china|global cues|weak|strong|cut|cuts|hike|hikes)\b/i;
const METAL_NOT = { gold: /goldman|golden|gold medal|gold coast|gold loan|gold card|goldilocks|black gold|green gold|white gold|gold standard of/i,
  silver: /silver lining|silver medal|silver jubilee|silver screen|silverline|silver lake|quicksilver|silverware|silver fox/i };
const PRICE_WORDS = /\b(price|prices|rate|rates|bullion|mcx|comex|ounce|oz|per 10 ?g(ram)?|per kg|rall(y|ies)|surges?|jumps?|soars?|climbs?|gains?|rises?|slips?|falls?|drops?|dips?|plunges?|tumbles?|slides?|eases?|steady|flat|record|all-time high|lifetime high|lows?|highs?|outlook|forecast|target|support|resistance|demand|hedge|safe[- ]haven)\b/i;
const OUTLOOK = /\b((gold|silver|bullion|price|prices)( price)? (outlook|forecast)|(outlook|forecast) (for|on) (gold|silver|bullion)|target|targets|expected to|may (touch|hit|test|rise|fall|reach|cross|trade|consolidate)|could (touch|hit|test|rise|fall|reach|cross)|likely to|seen (at|rising|falling|trading)|predict|support (at|near|level)|resistance|buy on dips|by (diwali|dhanteras|akshaya tritiya|march|december|year[- ]end|20\d\d)|what's next|where (is|are) .* headed|should you buy)\b/i;
/* ---------------- market mood: the trend and the why, in words, for India (Nifty) and the US (S&P 500) ---------------- */
function nyParts(t) { const o = {}; new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, weekday: 'short', hour: 'numeric', minute: 'numeric' })
  .formatToParts(new Date(t)).forEach(x => o[x.type] = x.value); return { wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday), m: (+o.hour % 24) * 60 + +o.minute }; }
// exchange holidays (same lists as the app): no session, so the last session's summary is kept as-is
const NSE_HOL = new Set(['2026-01-15','2026-01-26','2026-03-03','2026-03-26','2026-03-31','2026-04-03','2026-04-14',
  '2026-05-01','2026-05-28','2026-06-26','2026-09-14','2026-10-02','2026-10-20','2026-11-10','2026-11-24','2026-12-25',
  '2027-01-26','2027-03-10','2027-03-22','2027-03-26','2027-04-14','2027-04-15','2027-04-19','2027-05-17','2027-06-16','2027-10-29']);   // 2027: NSE circular CMTR/78111, 22 Dec 2026
const NYSE_HOL = new Set(['2026-01-01','2026-01-19','2026-02-16','2026-04-03','2026-05-25','2026-06-19','2026-07-03',
  '2026-09-07','2026-11-26','2026-12-25',
  '2027-01-01','2027-01-18','2027-02-15','2027-03-26','2027-05-31','2027-06-18','2027-07-05','2027-09-06','2027-11-25','2027-12-24']);   // 2027: nyse.com, read 18 Dec 2026
const exHoliday = (mkt, t) => (mkt === 'in' ? NSE_HOL : NYSE_HOL).has(new Date(t).toLocaleDateString('en-CA', { timeZone: mkt === 'in' ? 'Asia/Kolkata' : 'America/New_York' }));
function sessionOpen(mkt, t) {
  if (exHoliday(mkt, t)) return false;
  if (mkt === 'in') { const p = istParts(t), m = p.h * 60 + p.mi; return p.wd >= 1 && p.wd <= 5 && m >= 555 && m < 930; }
  const p = nyParts(t); return p.wd >= 1 && p.wd <= 5 && p.m >= 570 && p.m < 960;
}
// the summary stays "live" until 45 min after the close, so the final version is written once the closing-wrap articles are out
function summaryLive(mkt, t) {
  if (exHoliday(mkt, t)) return false;
  if (mkt === 'in') { const p = istParts(t), m = p.h * 60 + p.mi; return p.wd >= 1 && p.wd <= 5 && m >= 555 && m < 975; }
  const p = nyParts(t); return p.wd >= 1 && p.wd <= 5 && p.m >= 570 && p.m < 1005;
}
// headlines count only from the morning of the current session day (7 am India, so pre-market previews count / 7 am New York), so last week's stories can't explain today
function sessionCutoff(mkt, t) {
  if (mkt === 'in') { const p = istParts(t); return t - ((p.h * 60 + p.mi) * 60 + p.s) * 1e3 + 7 * 3600e3; }
  const p = nyParts(t); return t - p.m * 60e3 + 7 * 3600e3;
}
const MOOD_UP = /\b(inflows?|buying|easing (oil|crude|inflation|yields?)|rate[- ]cut hopes?|rall(y|ies)|gains?|optimism|upgrade|strong earnings|record high|recover(y|s|ing)?|rebound)/i;
const MOOD_DN = /\b(outflows?|selling|sell-?off|profit[- ]taking|rising (oil|crude|yields?)|fears?|worries|concerns?|weak|slump|tariffs?|hawkish|losses|slide|plunge|tumble|decline|caution|jitters|risk-off|pressure|drag)/i;
async function moodSummary(env, mkt, heads, move, dir) {
  if (!env.AI) throw new Error('no AI binding');
  const name = mkt === 'in' ? 'the Indian stock market (Nifty 50 / Sensex)' : 'the US stock market (S&P 500, Nasdaq, Dow)';
  const prompt = 'Latest market headlines about ' + name + ':\n' + heads.map(h => '- ' + h).join('\n') + '\n\n' + (move ? 'Fact: ' + move + '\n\n' : '') +
    'Write two short lines in plain English for someone glancing at a desk display:\n' +
    '"trend": max 12 words. Start with the WHOLE market\'s direction (e.g. "' + (mkt === 'in' ? 'Indian shares slip' : 'Wall Street falls') + '..."), then, if the headlines say so, which sectors lead or lag or how long the run has gone on. Never describe only one sector or one company. It must agree with the Fact above. Example: "Third straight day of gains; banks lead, IT lags".\n' +
    '"why": max 14 words on the main reasons the market moved today, as the market-wrap headlines explain them (ignore single-company stories unless headlines say they are moving or holding back the whole market). Be specific: name the event or factor the headlines point to (a big IPO, the Fed, earnings, oil, foreign investors); never vague phrases like "investors await news" or "market is down". Example: "Foreign investors are buying again on rate-cut hopes; easing crude helps". The reasons MUST explain the direction in the Fact: if the market is down, give reasons for a fall; if up, reasons for a rise. If no headline explains that direction, "why" is an empty string.\n' +
    'Rules: NO digits or numbers of any kind (no index levels, points, percentages, prices, amounts); words like "third" or "week" are fine. No predictions or advice. If the headlines give no reason, "why" is an empty string.\n' +
    'Reply with JSON only: {"trend":"","why":""}';
  let r;
  for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
    try { r = await env.AI.run(model, { messages: [{ role: 'system', content: 'You summarise market news faithfully. You never invent facts, numbers or forecasts.' }, { role: 'user', content: prompt }], max_tokens: 200, temperature: 0.1 }); break; }
    catch (e) { r = null; }
  }
  if (!r) throw new Error('AI unavailable');
  const txt = typeof r.response === 'string' ? r.response : JSON.stringify(r.response || '');
  const j = JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]);
  const clean = x => { const t = String(x || '').replace(/\s+/g, ' ').replace(/^["'\s]+|["'.\s]+$/g, '').trim(); return t.length > 6 && t.length < 110 && !/\d/.test(t) ? t[0].toUpperCase() + t.slice(1) : ''; };
  const out = { trend: clean(j.trend), why: clean(j.why) };
  if (!out.trend) throw new Error('no usable trend line: ' + txt.slice(0, 80));
  // safety check: a "why" that only gives reasons for the opposite move is dropped rather than shown
  if (out.why && dir < 0 && MOOD_UP.test(out.why) && !MOOD_DN.test(out.why)) out.why = '';
  if (out.why && dir > 0 && MOOD_DN.test(out.why) && !MOOD_UP.test(out.why)) out.why = '';
  return out;
}
async function jobMood(env) {
  const d = await dbGet(env, ['news_Markets', 'news_USMarkets', 'mood', 'sheet1']), now = Date.now(), old = d.mood?.v || {}, out = { ...old }, notes = [];
  const pct = sym => { const r = (d.sheet1?.v || []).find(x => String(x[0] || '').trim() === sym); const p = r && parseFloat(r[1]), c = r && parseFloat(r[2]);
    return p && isFinite(c) && p !== c ? c / (p - c) * 100 : null; };
  for (const [mkt, key, sym, lab] of [['in', 'news_Markets', 'INDEXNSE:NIFTY_50', 'Nifty 50'], ['us', 'news_USMarkets', 'INDEXSP:.INX', 'S&P 500']]) {
    const cur = old[mkt], open = summaryLive(mkt, now), trading = sessionOpen(mkt, now);
    // while the market is open: refresh every 30 min; once it closes: one final version, then hold until the next session
    const MOOD_V = 6, hol = exHoliday(mkt, now), dayStart = sessionCutoff(mkt, now) - 7 * 3600e3;
    // exchange holiday: keep the last session's summary; only if one was (wrongly) written today, redo it once from the last session's news
    const due = hol ? !cur || (!cur.redo && cur.at >= dayStart) : !cur || cur.v !== MOOD_V || (open ? now - cur.at > 30 * 60e3 || cur.final : !cur.final);
    if (!due) { notes.push(mkt + ' kept (' + (hol ? 'holiday' : cur.final ? 'final' : 'live') + ')'); continue; }
    // market-wrap headlines straight from the market feeds: ones that talk about the index or the market as a whole, newest first
    const feeds = mkt === 'in' ? [...FEEDS.Markets, ...FEEDS.MarketsMore] : FEEDS.USMarkets;
    const lists = await Promise.all(feeds.map(([u, s]) => readFeed(u, s)));
    const diag = feeds.map(([u, s], i) => s.replace(/\s+/g, '') + ':' + lists[i].length + '/' + lists[i].filter(x => x.t && x.t >= sessionCutoff(mkt, now)).length).join(' ');
    let cut = sessionCutoff(mkt, now);
    if (hol) { cut -= 86400e3; while (!sessionOpen(mkt, cut + 3 * 3600e3)) cut -= 86400e3; }
    const raw = lists.flat().filter(x => x.t && (hol ? x.t >= cut && x.t < dayStart : x.t >= Math.min(cut, now - 2 * 3600e3) && now - x.t < 20 * 3600e3)).sort((a, b) => b.t - a.t);
    const WRAP = mkt === 'in' ? /\b(sensex|nifty|gift nifty|dalal street|d-street|indian (stock |equity |share )?markets?|stock markets?|share markets?|markets? (today|live|close|closing|wrap|crash|fall|rally|update)|closing bell|opening bell|pre-?open|benchmarks?|fii|fpi|foreign (investors?|funds?)|bank nifty|midcaps?|smallcaps?|india vix)\b/i
                              : /\b(wall street|s&p( 500)?|nasdaq|dow( jones)?|us stocks|stock market|stocks (rise|fall|rally|slip|close|end|open|gain|drop)|market (today|close|wrap)|closing bell|treasur(y|ies) yields?|fed\b)/i;
    const seenT = new Set(), heads = raw.filter(x => WRAP.test(x.title) && (mkt === 'in' || (!US_JUNK.test(x.title) && !FOREIGN.test(x.title) && !/\b(thai|thailand|downer|asx|nzx|philippine|indonesia|malaysia|singapore|vietnam|poland|polish|brazil|mexic)/i.test(x.title) && !/\bvs\.? |better buy|dividend stocks|stocks? to (buy|watch)|should you buy|social security\b/i.test(x.title))) && !seenT.has(x.title.toLowerCase().slice(0, 50)) && seenT.add(x.title.toLowerCase().slice(0, 50)))
      .slice(0, 16).map(x => x.title);
    const pc = pct(sym), dir = pc == null || Math.abs(pc) < 0.15 ? 0 : Math.sign(pc);
    const move = pc == null ? '' : lab + ' is ' + (dir === 0 ? 'roughly flat' : dir > 0 ? 'up' : 'down') + (hol ? ' in the last session (the market is shut today for a holiday)' : ' today' + (trading ? ' so far' : ' at the close')) + '.';
    if (heads.length < 2) {
      // too little fresh news to explain the day (often early on a Monday): say only the direction, no reason, rather than borrow old stories
      if (pc == null) { notes.push(mkt + ' too few fresh headlines'); continue; }
      const who = mkt === 'in' ? 'Indian shares' : 'Wall Street';
      out[mkt] = { trend: who + (dir === 0 ? ' are steady' : dir > 0 ? ' are higher' : ' are lower') + (hol ? ' in the last session' : trading ? ' so far today' : ' today'), why: '', at: now, final: !open, v: MOOD_V, redo: hol || undefined };
      notes.push(mkt + ' direction only (' + heads.length + ' fresh headlines) [' + diag + ']'); continue;
    }
    try { const s = await moodSummary(env, mkt, heads, move, dir); out[mkt] = { ...s, at: now, final: !open, v: MOOD_V, redo: hol || undefined }; notes.push(mkt + (open ? ' live' : ' final') + ' (' + heads.length + ' headlines): ' + s.trend + ' | ' + (s.why || '-') + ' [' + diag + '] || ' + heads.slice(0, 6).map(h => h.slice(0, 60)).join(' ~ ')); }
    catch (e) { notes.push(mkt + ' AI failed: ' + String(e.message || e).slice(0, 80)); }
  }
  await dbPut(env, 'mood', out);
  return notes.join(' · ');
}
async function bullionSummary(env, recent, views, dirs = {}) {
  if (!env.AI) throw new Error('no AI binding');
  const fmt = l => l.length ? l.map(x => '- ' + x.title + ' (' + (x.source || '') + ')').join('\n') : '(none)';
  const word = d => d > 0 ? 'UP' : d < 0 ? 'DOWN' : 'about unchanged';
  const facts = ['gold', 'silver'].filter(m => dirs[m] != null).map(m => 'Fact: today\'s ' + m + ' rate in India is ' + word(dirs[m]) + ' versus yesterday.').join('\n');
  const prompt = (facts ? facts + '\n\n' : '') + 'Headlines from Indian business news in the last day or so.\n\nGOLD:\n' + fmt(recent.gold) + '\n\nGOLD analyst/outlook headlines (last 5 days):\n' + fmt(views.gold) +
    '\n\nSILVER:\n' + fmt(recent.silver) + '\n\nSILVER analyst/outlook headlines (last 5 days):\n' + fmt(views.silver) +
    '\n\nFor gold and for silver separately, write:\n"why": one plain sentence, max 9 words. It MUST start with "Falling on", "Rising on", "Steady as" or "Mixed as", matching the Fact for that metal (UP = "Rising on", DOWN = "Falling on"), then reasons the headlines give for THAT direction. Only real drivers of the metal price count (the dollar, interest rates or the Fed, inflation, safe-haven or geopolitical tension, central-bank buying, the rupee, festive or jewellery demand, ETF flows, tariffs, industrial demand for silver). News about a company or its CEO is NOT a reason. If no headline explains that direction with a real driver, use an empty string. Example: "Falling on a strong dollar and Fed rate-hike bets". No numbers unless in the headlines. Empty string if the headlines give no reason.\n' +
    '"experts": max 9 words stating what analysts/experts in these headlines expect next: a direction, range, target or support/resistance level that a headline actually states (e.g. "Weak near term; support near 1.28 lakh"). A headline that only asks a question ("more fall ahead or bounce back?") or says "what experts say" without the view is NOT a view: ignore it. Empty string if no headline states a view. Never add your own prediction.\n"n": how many headlines the experts line is based on.\n' +
    'Reply with JSON only: {"gold":{"why":"","experts":"","n":0},"silver":{"why":"","experts":"","n":0}}';
  let r;
  for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
    try { r = await env.AI.run(model, { messages: [{ role: 'system', content: 'You summarise news headlines faithfully. You never invent facts or forecasts.' }, { role: 'user', content: prompt }], max_tokens: 300, temperature: 0.1 }); break; }
    catch (e) { r = null; }
  }
  if (!r) throw new Error('AI unavailable');
  const txt = typeof r.response === 'string' ? r.response : JSON.stringify(r.response || '');
  const j = JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]);
  const clean = (x, ok) => { const t = String(x || '').replace(/\s+/g, ' ').replace(/^["'\s]+|["'.\s]+$/g, '').trim(); return ok && t.length > 6 && t.length < 90 ? t[0].toUpperCase() + t.slice(1) : ''; };
  const out = { at: Date.now() };
  for (const m of ['gold', 'silver']) { const o = j[m] || {};
    out[m] = { why: clean(o.why, recent[m].length > 0), experts: clean(o.experts, views[m].length + recent[m].length > 0), n: Math.min(+o.n || 0, views[m].length + recent[m].length) }; }
  // safety check: a why line pointing the opposite way to today's rate is dropped
  for (const m of ['gold', 'silver']) { const d = dirs[m], w = out[m].why;
    if (w && (!METAL_DRIVERS.test(w) || METAL_OFFTOPIC.test(w) || (d < 0 && /^rising\b/i.test(w)) || (d > 0 && /^falling\b/i.test(w)) || /no (clear )?reason|not (given|stated|mentioned|specified)|unclear|unknown/i.test(w))) out[m].why = ''; }
  // if nothing survives the checks, the lines are left blank (and hidden) rather than keeping an older, possibly wrong summary
  out.blank = !out.gold.why && !out.silver.why;
  return out;
}

// ---------------- gold: events and the trend read after each one (15 Dec 2026) ----------------
// Events that usually move gold, from the official calendars: US Fed (federalreserve.gov, revised 12 Nov 2026), US BLS jobs and
// CPI (bls.gov 2027 schedule), RBI MPC (rbi.org.in, 23 Mar 2026). Times in IST (the US switches clocks 14 Mar and 7 Nov 2027).
// [time, name, big, hint, short name for the read line]. The Budget date follows the 1 Feb custom; not confirmed for 2027 yet.
// RBI's 2027-28 dates come out around March 2027: add them then.
const GOLD_EVENTS = [
  ['2026-12-04T10:00+05:30', 'RBI rate decision', 0, 'the rupee and Indian gold prices react', 'RBI'],
  ['2026-12-04T19:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2026-12-10T00:30+05:30', 'US Fed rate decision', 1, 'lands after midnight · Indian prices move next morning', 'Fed'],
  ['2026-12-10T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-01-08T19:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-01-13T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-01-28T00:30+05:30', 'US Fed rate decision', 1, 'lands after midnight · Indian prices move next morning', 'Fed'],
  ['2027-02-01T11:00+05:30', 'Union Budget (expected date)', 0, 'import duty changes move Indian gold prices', 'Budget'],
  ['2027-02-05T10:00+05:30', 'RBI rate decision', 0, 'the rupee and Indian gold prices react', 'RBI'],
  ['2027-02-05T19:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-02-11T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-03-05T19:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-03-10T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-03-17T23:30+05:30', 'US Fed rate decision', 1, 'late tonight · Indian prices move next morning', 'Fed'],
  ['2027-04-02T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-04-13T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-04-28T23:30+05:30', 'US Fed rate decision', 1, 'late tonight · Indian prices move next morning', 'Fed'],
  ['2027-05-07T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-05-12T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-06-04T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-06-09T23:30+05:30', 'US Fed rate decision', 1, 'late tonight · Indian prices move next morning', 'Fed'],
  ['2027-06-10T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-07-02T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-07-14T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-07-28T23:30+05:30', 'US Fed rate decision', 1, 'late tonight · Indian prices move next morning', 'Fed'],
  ['2027-08-06T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-08-11T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-09-03T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-09-14T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-09-15T23:30+05:30', 'US Fed rate decision', 1, 'late tonight · Indian prices move next morning', 'Fed'],
  ['2027-10-08T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-10-14T18:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-11-05T18:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-11-10T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
  ['2027-11-18T00:30+05:30', 'US Fed rate decision', 1, 'lands after midnight · Indian prices move next morning', 'Fed'],
  ['2027-12-03T19:00+05:30', 'US jobs report', 1, 'strong jobs usually pull gold down, weak jobs lift it', 'Jobs'],
  ['2027-12-10T19:00+05:30', 'US inflation (CPI)', 0, 'hot inflation usually pressures gold', 'CPI'],
];
// ---------------- market events for the "Markets · today & next" slide (18 Dec 2026) ----------------
// [time, name, who it affects: 'in' | 'us' | 'both']. Times in IST; a date alone means the day, with no time published.
// India CPI: MoSPI advance release calendar 2026-27 (12th of the month, 4 pm; the calendar ends March 2027) and India GDP dates from the
// same calendar (no times given). US GDP and PCE inflation: BEA 2027 schedule, 8:30 am New York (19:00 IST in winter, 18:00 from 14 Mar 2027);
// the schedule read covers Jan–Jun 2027. The Fed, US jobs, US CPI, RBI and Budget rows come from GOLD_EVENTS (one list of dates).
// Add the next months when MoSPI and BEA publish them. Holidays come from NSE_HOL / NYSE_HOL above.
const MKT_EVENTS = [
  ['2027-01-07', 'India GDP: first estimate for FY27', 'in'],
  ['2027-01-12T16:00+05:30', 'India CPI inflation', 'in'],
  ['2027-02-12T16:00+05:30', 'India CPI inflation', 'in'],
  ['2027-02-26', 'India GDP: Q3 estimate', 'in'],
  ['2027-03-12T16:00+05:30', 'India CPI inflation', 'in'],
  ['2027-01-28T19:00+05:30', 'US GDP and PCE inflation', 'us'],
  ['2027-02-25T19:00+05:30', 'US GDP and PCE inflation', 'us'],
  ['2027-03-31T18:00+05:30', 'US GDP and PCE inflation', 'us'],
  ['2027-04-29T18:00+05:30', 'US GDP and PCE inflation', 'us'],
  ['2027-05-27T18:00+05:30', 'US GDP and PCE inflation', 'us'],
  ['2027-06-25T18:00+05:30', 'US GDP and PCE inflation', 'us'],
];
function mktEvents(now = Date.now()) {
  try {
    const today = istDayOf(now), out = [];
    for (const e of GOLD_EVENTS) out.push([e[0], e[1] === 'US inflation (CPI)' ? 'US CPI inflation' : e[1], /Fed/.test(e[1]) ? 'both' : /^US/.test(e[1]) ? 'us' : 'in']);
    for (const e of MKT_EVENTS) out.push(e);
    for (const d of NSE_HOL) out.push([d, 'NSE closed (market holiday)', 'in']);
    for (const d of NYSE_HOL) out.push([d, 'NYSE closed (market holiday)', 'us']);
    const when = e => e[0].length === 10 ? Date.parse(e[0] + 'T00:00:00+05:30') : Date.parse(e[0]);
    return out.filter(e => e[0].length === 10 ? e[0] >= today : when(e) > now - 6 * 3600e3).filter(e => when(e) < now + 120 * 864e5).sort((a, b) => when(a) - when(b));
  } catch (e) { return []; }   // never let this list break the feed
}
// The read: from 3 hours after an event (headlines are out by then) the AI says what happened and which way analysts in the
// headlines expect gold to go (↗ / ↘ / ↔) — their view, never our own forecast. 48 hours after the event it is checked against
// India's 24K rate (GoodReturns): ↗ right if gold rose ≥0.25%, ↘ right if it fell ≥0.25%, ↔ right if it stayed within ±0.5%.
// The last 20 checks give the track record. Runs in the 5-minute judge cron (own allowance of outside calls); usually it does
// nothing at all: feeds and AI only once per event.
async function jobGoldRead(env) {
  const now = Date.now(), evs = GOLD_EVENTS.map(e => ({ t: Date.parse(e[0]), name: e[1], short: e[4] }));
  const d = await dbGet(env, ['gold_read', 'gr_gold']), R = d.gold_read?.v || { track: [] }, G = d.gr_gold?.v || {};
  const days = Object.keys(G).filter(x => /^\d{4}-/.test(x)).sort(), rate = days.length ? +G[days.at(-1)] : null;
  const notes = [];
  // check a read that has come due
  if (R.cur && !R.cur.res && now >= R.cur.evT + 48 * 3600e3 && rate && R.cur.p0) {
    const chg = rate / R.cur.p0 - 1, dir = R.cur.dir;
    const ok = dir === 'up' ? chg >= 0.0025 : dir === 'down' ? chg <= -0.0025 : Math.abs(chg) < 0.005;
    R.cur.res = { ok, chg: +(chg * 100).toFixed(2), at: now };
    R.track = [...(R.track || []), ok ? 1 : 0].slice(-20);
    notes.push('checked ' + R.cur.short + ' ' + dir + ' → ' + (ok ? 'right' : 'wrong') + ' (' + R.cur.res.chg + '%)');
  }
  // a new read for the latest event that is 3–30 hours old
  const ev = evs.filter(e => e.t <= now - 3 * 3600e3 && e.t > now - 30 * 3600e3).sort((a, b) => b.t - a.t)[0];
  if (ev && (!R.cur || R.cur.evT !== ev.t)) {
    const lists = await Promise.all(BULLION_FEEDS.map(([u, s]) => readFeed(u, s)));
    const heads = lists.flat().filter(x => x.t && x.t > ev.t - 6 * 3600e3 && /\bgold\b/i.test(x.title) && !METAL_NOT.gold.test(x.title))
      .filter((x, i, l) => l.findIndex(y => y.title.toLowerCase().slice(0, 50) === x.title.toLowerCase().slice(0, 50)) === i).slice(0, 20);
    if (heads.length >= 2) {
      const prompt = 'Event: ' + ev.name + ' (' + new Date(ev.t).toISOString().slice(0, 16) + ' UTC).\nGold headlines since then:\n' + heads.map(x => '- ' + x.title + ' (' + (x.source || '') + ')').join('\n') +
        '\n\nFrom these headlines only:\n"what": what the event turned out to be, max 6 words, e.g. "Fed cut rates by 0.25%", "US inflation came in hot", "RBI kept rates unchanged". Empty if the headlines do not say.\n' +
        '"dir": which way the analysts and reports in these headlines expect gold to move over the next few days: "up", "down" or "flat". Use "flat" if they disagree or do not say.\n"lean": how many of the headlines lean that way (a number).\n' +
        'Reply with JSON only: {"what":"","dir":"","lean":0}';
      let r = null;
      for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
        try { r = await env.AI.run(model, { messages: [{ role: 'system', content: 'You summarise news headlines faithfully. You never invent facts or forecasts.' }, { role: 'user', content: prompt }], max_tokens: 120 }); break; } catch (e) { r = null; notes.push('AI error ' + String(e.message || e).slice(0, 60)); } }
      try { const txt = typeof r?.response === 'string' ? r.response : JSON.stringify(r?.response || ''), j = JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]);
        const dir = ['up', 'down', 'flat'].includes(String(j.dir).toLowerCase()) ? String(j.dir).toLowerCase() : '';
        const what = String(j.what || '').replace(/\s+/g, ' ').replace(/^["'\s]+|["'.\s]+$/g, '').slice(0, 40);
        if (dir && rate) { R.cur = { evT: ev.t, name: ev.name, short: ev.short, what, dir, lean: Math.min(+j.lean || 0, heads.length), n: heads.length, p0: rate, at: now }; notes.push('read ' + ev.short + ': ' + dir + ' (' + heads.length + ' headlines)'); }
        else notes.push('no read (' + (dir ? 'no gold rate' : 'no clear answer') + ')');
      } catch (e) { notes.push('read failed'); }
    } else notes.push('waiting for headlines on ' + ev.short + ' (' + heads.length + ')');
  }
  await dbPut(env, 'gold_read', R);
  return notes.join(' · ') || ('idle' + (R.cur ? ' · last ' + R.cur.short + ' ' + R.cur.dir + (R.cur.res ? (R.cur.res.ok ? ' ✓' : ' ✗') : ' (checking)') : '') + ' · track ' + (R.track || []).reduce((a, b) => a + b, 0) + '/' + (R.track || []).length);
}
async function jobBullion(env) {
  return 'off: the bullion slide now shows the dip view and event dates (26 Nov 2026), so no AI summary is needed';   // saves the daily AI allowance for translations
  const lists = await Promise.all(BULLION_FEEDS.map(([u, s]) => readFeed(u, s)));
  const all = lists.flat().filter(x => x.t).sort((a, b) => b.t - a.t), now = Date.now(), seen = new Set(), out = {};
  for (const m of ['gold', 'silver']) {
    const hits = all.filter(x => METAL_RE[m].test(x.title) && !METAL_NOT[m].test(x.title) && PRICE_WORDS.test(x.title) && (!METAL_OFFTOPIC.test(x.title) || METAL_PRICE_TALK.test(x.title)) && !/^(gold|silver) (rate|price)s? today:?\s*(check|in )/i.test(x.title))
      .filter(x => { const k = x.title.toLowerCase().slice(0, 60); if (seen.has(m + k)) return false; seen.add(m + k); return true; });
    const pick = x => x && { t: x.title, src: x.source || '', at: x.t, u: /^https?:\/\//.test(x.link) ? x.link : '' };
    // a headline naming only the other metal belongs there; one naming both counts for both
    const mine = hits.filter(x => m === 'gold' || !/\bgold\b/i.test(x.title) || /\bsilver\b.*\b(falls?|rises?|jumps?|slips?|gains?|drops?|surges?|tumbles?|climbs?)/i.test(x.title));
    out[m] = { why: pick(mine.find(x => now - x.t < 30 * 3600e3 && !OUTLOOK.test(x.title))), view: pick(mine.find(x => now - x.t < 5 * 86400e3 && OUTLOOK.test(x.title))) };
  }
  // Option B: an AI summary of what the reports say — why it moved, and what experts expect (never our own forecast)
  const recent = { gold: [], silver: [] };
  for (const m of ['gold', 'silver']) recent[m] = all.filter(x => now - x.t < 36 * 3600e3 && METAL_RE[m].test(x.title) && !METAL_NOT[m].test(x.title) && PRICE_WORDS.test(x.title) && (!METAL_OFFTOPIC.test(x.title) || METAL_PRICE_TALK.test(x.title)))
    .filter((x, i, l) => l.findIndex(y => y.title.toLowerCase().slice(0, 50) === x.title.toLowerCase().slice(0, 50)) === i).slice(0, 14);
  const views = { gold: all.filter(x => now - x.t < 5 * 86400e3 && /\bgold\b/i.test(x.title) && OUTLOOK.test(x.title)).slice(0, 6),
                  silver: all.filter(x => now - x.t < 5 * 86400e3 && /\bsilver\b/i.test(x.title) && OUTLOOK.test(x.title)).slice(0, 6) };
  const gr = await dbGet(env, ['gr_gold', 'gr_silver']), dirs = {};
  for (const [m, k] of [['gold', 'gr_gold'], ['silver', 'gr_silver']]) { const v = gr[k]?.v || {}, ks = Object.keys(v).filter(x => /^\d{4}-/.test(x)).sort();
    if (ks.length >= 2) { const a = v[ks[ks.length - 1]], b = v[ks[ks.length - 2]]; dirs[m] = Math.abs(a - b) / b < 0.001 ? 0 : Math.sign(a - b); } }
  const sig = 'p7' + JSON.stringify(dirs) + JSON.stringify([recent, views].map(o => [o.gold.map(x => x.title), o.silver.map(x => x.title)]));
  const old = (await dbGet(env, ['news_Bullion'])).news_Bullion;
  let sum = old && old.v && old.v.sum, aiNote = 'kept';
  if (!sum || !String(old.v.sig || '').startsWith(sig.slice(0, 2)) || (old.v.sig !== sig && now - (sum.at || 0) > 25 * 60e3) || now - (sum.at || 0) > 6 * 3600e3) {
    try { sum = await bullionSummary(env, recent, views, dirs); aiNote = 'new'; } catch (e) { aiNote = 'AI failed: ' + String(e.message || e).slice(0, 80); if (sum && now - sum.at > 12 * 3600e3) sum = null; }
  }
  out.sum = sum || null; out.sig = aiNote === 'new' ? sig : (old && old.v && old.v.sig) || '';   // only a fresh summary moves the signature on
  await dbPut(env, 'news_Bullion', out);
  const n = lists.reduce((a, l) => a + l.length, 0);
  return 'summary ' + aiNote + ': ' + (sum ? ['gold', 'silver'].map(m => m + ' why=' + (sum[m]?.why || '-') + ' | experts=' + (sum[m]?.experts || '-') + ' (' + (sum[m]?.n || 0) + ')').join(' · ') : 'none') + ' [' + recent.gold.length + 'g/' + recent.silver.length + 's headlines, ' + n + ' read]';
}
// US watchlist news: the same, from US business feeds, for the stocks in the US watchlist
const WATCH_FEEDS_US = [...FEEDS.USMarkets,
  ['https://www.cnbc.com/id/10000664/device/rss/rss.html', 'CNBC'], ['https://www.cnbc.com/id/19854910/device/rss/rss.html', 'CNBC'],
  ['https://feeds.content.dowjones.io/public/rss/mw_bulletins', 'MarketWatch'], ['https://www.nasdaq.com/feed/rssoutbound?category=Stocks', 'Nasdaq'],
  ['https://www.nasdaq.com/feed/rssoutbound?category=Technology', 'Nasdaq'], ['https://seekingalpha.com/feed.xml', 'Seeking Alpha'],
  ['https://www.livemint.com/rss/technology', 'Mint'], ['https://economictimes.indiatimes.com/tech/rssfeeds/13357270.cms', 'Economic Times']];
Object.assign(ALIAS, { 'NASDAQ:GOOGL': ['Alphabet', 'Google', 'Waymo', 'YouTube'], 'NASDAQ:GOOG': ['Alphabet', 'Google'], 'NYSE:TSM': ['TSMC', 'Taiwan Semiconductor'], 'NASDAQ:META': ['Meta Platforms', 'Facebook', 'Instagram'],
  'NASDAQ:NVDA': ['Nvidia'], 'NASDAQ:MSFT': ['Microsoft'], 'NASDAQ:AAPL': ['Apple', 'iPhone'], 'NASDAQ:AMZN': ['Amazon', 'AWS'], 'NYSE:CRM': ['Salesforce'], 'NASDAQ:TSLA': ['Tesla'] });
const judgeKey = h => h.sym + '|' + String(h.title).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 70);
// The news judge on its own (15 Dec 2026): India and US queues from jobWatch, newest first, at most 45 headlines a run
// (3 AI calls). Verdicts in D1 'judged' {key: [keep, why, at]} for 7 days; the effect/tag question was removed on 18 Dec 2026 (no tags in the app).
async function jobJudge(env) {
  const d = await dbGet(env, ['judged', 'judge_q_in', 'judge_q_us']), J = d.judged?.v || {}, cutJ = Date.now() - 7 * 864e5;
  Object.keys(J).forEach(k => { if (!(J[k][2] > cutJ)) delete J[k]; });
  const q = [...(d.judge_q_in?.v || []), ...(d.judge_q_us?.v || [])].filter(h => !J[judgeKey(h)]);
  const todo = [...new Map(q.map(h => [judgeKey(h), h])).values()].sort((a, b) => b.t - a.t).slice(0, 45);
  if (!todo.length) return 'nothing to judge';
  const dbg = [], v = await judgeHeadlines(env, todo.map(h => ({ t: h.title, d: h.desc || '', co: [h.name || h.tick] })), dbg);
  let kept = 0, done = 0;
  todo.forEach((h, i) => { if (!v[i]) return; done++; J[judgeKey(h)] = [v[i].keep ? 1 : 0, v[i].why, Date.now()];
    if (v[i].keep) kept++; });
  await dbPut(env, 'judged', J);
  const err = dbg.find(x => x.startsWith('error'));
  return `judged ${done}/${todo.length} (queue ${q.length}), kept ${kept}` + (err ? ' · AI ERROR ' + err.slice(0, 150) : '');
}
async function jobWatch(env, us) {
  const list = ((((await getCfg(env)).watch || {})[us ? 'us' : 'in']) || []).filter(x => !/^INDEX/.test(x.sym));
  const FEEDS_W = us ? WATCH_FEEDS_US : WATCH_FEEDS;
  const ms = list.map(x => [x, stockMatcher(x)]);
  const lists = await Promise.all(FEEDS_W.map(([u, s]) => readFeed(u, s)));
  const perFeed = FEEDS_W.map((f, i) => [f[1], lists[i].length]).reduce((o, [n, c]) => (o[n] = (o[n] || 0) + c, o), {});
  const count = {}, hits = [];
  lists.flat().sort((a, b) => b.t - a.t).forEach(it => {
    if (NOISE.test(it.title)) return;
    const named = ms.filter(([, f]) => f(it.title)); if (!named.length || named.length >= 3) return;   // a list of 3+ of your stocks is a market roundup
    const m = named[0];
    hits.push({ ...it, sym: m[0].sym, tick: m[0].tick });
  });
  // US: each stock's own Yahoo Finance feed (about that stock even when the headline doesn't name it); at most 12 stocks a run
  if (us) { const pick = list.slice().sort(() => Math.random() - .5).slice(0, 12);
    const yl = await Promise.all(pick.map(x => readFeed('https://feeds.finance.yahoo.com/rss/2.0/headline?s=' + encodeURIComponent(x.tick || x.sym.split(':')[1]) + '&region=US&lang=en-US', 'Yahoo Finance')));
    perFeed['Yahoo Finance (per stock)'] = yl.flat().length;
    pick.forEach((x, i) => yl[i].forEach(it => { if (!NOISE.test(it.title) && !hits.some(h => h.sym === x.sym && h.title === it.title)) hits.push({ ...it, sym: x.sym, tick: x.tick }); })); }
  // relevance (Shivam 8 Dec): only headlines that tell an investor something new about the company. Since 15 Dec the AI judging
  // runs on its own (jobJudge, its own cron, so its own Cloudflare allowance of outside calls; reading ~25 feeds here used it up
  // and the AI calls were refused). Here: queue the new headlines for it and use its verdicts (remembered 7 days). A headline it
  // hasn't judged yet waits up to 30 minutes, then shows anyway (so a failing judge never empties the slide).
  let judgedNote = '';
  try {
    const J = (await dbGet(env, ['judged'])).judged?.v || {}, nameOf = Object.fromEntries(list.map(x => [x.sym, x.name])), now = Date.now();
    const fresh = [...new Map(hits.filter(h => !J[judgeKey(h)] && h.t > now - 48 * 3600e3).map(h => [judgeKey(h), h])).values()];
    const qk = us ? 'judge_q_us' : 'judge_q_in';
    await dbPut(env, qk, fresh.sort((a, b) => b.t - a.t).slice(0, 90).map(h => ({ sym: h.sym, tick: h.tick, name: nameOf[h.sym] || h.tick, title: h.title, desc: String(h.desc || '').slice(0, 300), t: h.t })));
    const before = hits.length, keepIt = h => { const v = J[judgeKey(h)]; return v ? v[0] === 1 : !(h.t > now - 30 * 60e3); };
    for (let i = hits.length - 1; i >= 0; i--) if (!keepIt(hits[i])) hits.splice(i, 1);
    judgedNote = ` · waiting for judge ${fresh.length}, kept ${hits.length}/${before}`;
  } catch (e) { judgedNote = ' · judge error ' + String(e.message || e).slice(0, 40); }
  const top = pickTop(hits, { keep: 8, per: 3, ageH: 48, skip: x => { if ((count[x.sym] || 0) >= 2) return true; count[x.sym] = (count[x.sym] || 0) + 1; return false; } });
  // remember each stock's headlines for a week (the daily theme line is written from these)
  try { const mk = us ? 'heads_us' : 'heads_in', mem = (await dbGet(env, [mk]))[mk]?.v || {}, cut = Date.now() - 7 * 864e5;
    hits.forEach(h => { const tx = String(h.title || h.text || '').replace(/\s+-\s+[^-]{2,40}$/, '').trim(); if (!tx || !(h.t > cut)) return;
      const a = mem[h.sym] = (mem[h.sym] || []).filter(x => x.t > cut); if (!a.some(x => x.text === tx)) a.push({ t: h.t, text: tx }); a.sort((x, y) => y.t - x.t); a.splice(10); });
    Object.keys(mem).forEach(k => { mem[k] = mem[k].filter(x => x.t > cut); if (!mem[k].length) delete mem[k]; });
    await dbPut(env, mk, mem); } catch (e) {}
  // each stock's own news list for the detail pop-up: company headlines plus (India) its sector's headlines, kept for 7 days
  try {
    const sk = us ? 'news_BySymUS' : 'news_BySym', mem = (await dbGet(env, [sk]))[sk]?.v || {}, cut = Date.now() - 7 * 864e5, add = (sym, it, kind, label) => {
      const tx = String(it.title || '').trim(); if (!tx || !(it.t > cut)) return;
      const a = mem[sym] = (mem[sym] || []).filter(x => x.at > cut), key = tx.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 50), ws = words(tx);
      if (a.some(x => x.k === key || sameStory(words(x.t), ws))) return;
      a.push({ t: tx, src: it.source || '', u: /^https?:\/\//.test(it.link) ? it.link : '', at: it.t, kind, label, k: key });
    };
    hits.forEach(h => add(h.sym, h, 'co', h.tick));
    {
      const extra = us ? [] : await Promise.all((FEEDS.India || []).map(([u, s2]) => readFeed(u, s2)));
      const pool = [...lists.flat(), ...extra.flat()].filter(x => x.t > cut && !NOISE.test(x.title)), mine = new Set(list.map(x => x.sym));
      for (const [name, sec] of Object.entries(SECTORS)) { const hs = pool.filter(x => sec.re.test(x.title));
        sec.syms.filter(sy => mine.has(sy)).forEach(sy => hs.forEach(h => add(sy, h, 'sec', name))); }
    }
    { const J = (await dbGet(env, ['judged'])).judged?.v || {};
      Object.keys(mem).forEach(sym => { mem[sym] = mem[sym].filter(x => { if (x.kind !== 'co') return true; const j = J[sym + '|' + String(x.t).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 70)]; return !j || j[0] === 1; }); }); }
    for (const k of Object.keys(mem)) {               // company news first, then newest; at most 6 per stock
      mem[k] = mem[k].filter(x => x.at > cut && !NOISE.test(x.t)).sort((a, b) => (a.kind === 'co' ? 0 : 1) - (b.kind === 'co' ? 0 : 1) || b.at - a.at).slice(0, 6);
      if (!mem[k].length) delete mem[k]; }
    await dbPut(env, sk, mem);
    // the Portfolio News slide comes from the same lists (27 Nov 2026): company news first (newest, one per stock), then sector
    // news (one per sector) to fill 8; last 4 days. Each item keeps its label so the slide shows "BEL" or "Defence".
    const fresh = Date.now() - 4 * 864e5, tickOf = Object.fromEntries(list.map(x => [x.sym, x.tick])), all = [];
    Object.entries(mem).forEach(([sym, a]) => a.forEach(x => x.at > fresh && all.push({ ...x, sym })));
    all.sort((a, b) => b.at - a.at);
    const seen = new Set(), usedSym = new Set(), usedSec = new Set(), slide = [];
    const take = x => { const k = x.t.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 50); if (seen.has(k) || slide.length >= 8) return; seen.add(k);
      slide.push({ text: x.t + (x.src ? ' - ' + x.src : ''), link: x.u, sym: x.sym, tick: x.kind === 'co' ? (tickOf[x.sym] || x.label) : '', kind: x.kind, label: x.label, at: x.at }); };
    all.filter(x => x.kind === 'co').forEach(x => { if (!usedSym.has(x.sym)) { usedSym.add(x.sym); take(x); } });
    all.filter(x => x.kind === 'sec').forEach(x => { if (!usedSec.has(x.label)) { usedSec.add(x.label); take(x); } });
    top.length = 0; slide.forEach(x => top.push(x));
  } catch (e) {}
  await dbPut(env, us ? 'news_WatchUS' : 'news_Watch', top);      // an empty list is fine: the slide hides itself
  return judgedNote.replace(/^ · /, '') + ' · ' + top.length + ' headlines for ' + new Set(top.map(x => x.tick)).size + ' stocks, from ' + hits.length + ' matches (' + Object.entries(perFeed).map(([n, c]) => n + ' ' + c).join(', ') + ')';   // judge first: the stored note is cut at 300 characters
}

/* ---------------- gold & silver: IBJA (India Bullion and Jewellers Association) ----------------
   The official national rates (before GST and making charges), published on working days around noon and 5 pm.
   Their home page carries about four months of daily rates in two hidden fields: gold 999 per 10 g, silver 999 per kg. */
const unesc = t => String(t).replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function jobMetals(env) {
  const notes = [];
  // gold: Bangalore jewellers' 24K rate per gram from GoodReturns (its page lists the last 10 days; the server keeps every day it sees)
  try {
    const page = await get('https://www.goodreturns.in/gold-rates/bangalore.html');
    const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
    const cell = h => h.replace(/<[^>]+>/g, ' ').replace(/&#x20b9;|&#8377;|&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const rupees = t => { const m = t.match(/₹?\s*([\d,]{4,})/); return m ? num(m[1]) : null; };
    const seen = {};
    (page.match(/<tr[\s\S]*?<\/tr>/g) || []).forEach(tr => {
      const td = (tr.match(/<td[\s\S]*?<\/td>/g) || []).map(cell); if (td.length < 2) return;
      const d = td[0].match(/^([A-Z][a-z]{2}) (\d{1,2}), (\d{4})$/); if (!d || !MON[d[1]]) return;
      const k24 = rupees(td[1]), k22 = td[2] ? rupees(td[2]) : null;
      if (!k24 || k24 < 3000 || k24 > 60000 || (k22 && k22 > k24)) return;          // 24K per gram, never below the 22K beside it
      const k = `${d[3]}-${p2(MON[d[1]])}-${p2(+d[2])}`; if (!seen[k]) seen[k] = k24;   // first table wins (the 10-day one)
    });
    const n = Object.keys(seen).length; if (n < 3) throw new Error('GoodReturns gold table not found');
    const hist = (await dbGet(env, ['gr_gold'])).gr_gold?.v || {};
    Object.assign(hist, seen);
    // first time only: add older days the server saved from the sheet (also GoodReturns), if they agree on the days both have
    if (!hist._seeded) {
      const old = (await dbGet(env, ['metal_hist'])).metal_hist?.v || {}, both = Object.keys(seen).filter(k => old[k] && old[k].gold);
      const agree = both.length >= 2 && both.every(k => Math.abs(old[k].gold - seen[k]) / seen[k] < 0.005);
      if (agree) Object.keys(old).forEach(k => { if (!hist[k] && old[k].gold) hist[k] = old[k].gold; });
      hist._seeded = agree ? 'sheet' : 'none';
    }
    const keys = Object.keys(hist).filter(k => /^\d{4}-/.test(k)).sort(); keys.slice(0, Math.max(0, keys.length - 400)).forEach(k => delete hist[k]);
    await dbPut(env, 'gr_gold', hist);
    const last = keys[keys.length - 1];
    notes.push(`gold (GoodReturns) ₹${hist[last]}/g (${last}), ${n} on page, ${keys.length} days kept, older days from sheet: ${hist._seeded}`);
  } catch (e) { notes.push('gold (GoodReturns): ' + (e.message || e)); }
  // IBJA: kept only as the backup for gold and silver
  try {
  const html = await get('https://www.ibjarates.com/');
  const field = id => { const m = html.match(new RegExp('id="' + id + '"\\s+value="([^"]*)"')) || html.match(new RegExp('value="([^"]*)"\\s+id="' + id + '"')); return m ? JSON.parse(unesc(m[1])) : null; };
  const G = field('HdnGold'), S = field('HdnSilver');
  if (!G || !S) throw new Error('IBJA page layout changed (no rate history found)');
  const iso = l => { const m = String(l).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
  const series = (labels, vals, div) => labels.map((l, i) => ({ date: iso(l), p: vals[i] != null ? +vals[i] / div : null })).filter(x => x.date && x.p > 0);
  const gold = series(G.labels || [], G.purity999 || [], 10);          // → per gram
  const silver = series(S.labels || [], S.silverRate || [], 1);        // per kg
  if (gold.length < 5 || silver.length < 5) throw new Error('IBJA history too short');
  // the latest published rate (today's noon/5 pm) can be newer than the history: add it as today's point
  const now = num((html.match(/id="GoldRatesCompare999"[^>]*>\s*([\d,.]+)/) || [])[1]);
  const p = istParts(), today = `${p.y}-${p2(p.mo)}-${p2(p.d)}`, weekday = p.wd >= 1 && p.wd <= 5;
  if (now && weekday && p.h >= 12 && gold[gold.length - 1].date !== today && Math.abs(now - gold[gold.length - 1].p) > 0.5) gold.push({ date: today, p: now, live: true });
  const o = { gold, silver, at: Date.now() };
  await dbPut(env, 'ibja', o);
  const g = gold[gold.length - 1];
  notes.push(`backup IBJA ₹${g.p}/g (${g.date})`);
  } catch (e) { notes.push('backup IBJA: ' + (e.message || e)); }
  // silver: Bangalore jewellers' rate from GoodReturns (its page lists the last 10 days; the server keeps every day it sees)
  let sNote = '';
  try {
    const page = await get('https://www.goodreturns.in/silver-rates/bangalore.html');
    const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
    const re = /<td>\s*([A-Z][a-z]{2}) (\d{1,2}), (\d{4})\s*<\/td>\s*<td>[^<]*<\/td>\s*<td>[^<]*<\/td>\s*<td>\s*(?:&#x20b9;|₹)\s*([\d,]+)/g;
    const hist = (await dbGet(env, ['gr_silver'])).gr_silver?.v || {};
    let m, n = 0;
    while ((m = re.exec(page))) { if (!MON[m[1]]) continue; hist[`${m[3]}-${p2(MON[m[1]])}-${p2(+m[2])}`] = num(m[4]); n++; }
    if (!n) throw new Error('GoodReturns silver table not found');
    const keys = Object.keys(hist).sort(); keys.slice(0, Math.max(0, keys.length - 400)).forEach(k => delete hist[k]);
    await dbPut(env, 'gr_silver', hist);
    const last = keys[keys.length - 1];
    sNote = `silver (GoodReturns) ₹${hist[last]}/kg (${last}), ${keys.length} days kept`;
  } catch (e) { sNote = 'silver (GoodReturns): ' + (e.message || e); }
  notes.push(sNote);
  if (/^(gold|silver) \(GoodReturns\):/.test(notes[0]) && /^silver \(GoodReturns\):/.test(sNote) && /^backup IBJA:/.test(notes[1] || '')) throw new Error(notes.join(' · '));
  return notes.join(' · ');
}

/* ---------------- the timer ---------------- */
/* ---------------- market outlook (before the Indian open) and recap (after the close): free Yahoo data only ---------------- */
// The opening estimate's numbers come from tools/outlook-fit.mjs (GitHub, weekly) through /v1/model; this job only applies them.
const OUT_H = ['ES=F', 'BZ=F', 'INR=X', '^N225', '^HSI', '^STOXX50E'], OUT_D = ['^GSPC', '^IXIC', '^INDIAVIX', '^NSEI', '^VIX'];
// New York wall time → UTC ms, and the New York date of a moment
const nyOff = t => Date.parse(new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York' })) - Date.parse(new Date(t).toLocaleString('en-US', { timeZone: 'UTC' }));
const nyAt = (day, hh, mm = 0) => { const g = Date.parse(day + 'T00:00:00Z') + hh * 3600e3 + mm * 60e3; return g - nyOff(g + 5 * 3600e3); };
const nyDayOf = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
async function ybars(sym, range, interval) {
  const x = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(sym) + '?range=' + range + '&interval=' + interval, { json: true })).chart.result[0], q = x.indicators.quote[0];
  return { meta: x.meta, bars: (x.timestamp || []).map((t, k) => ({ t: t * 1000, o: q.open[k], h: q.high[k], l: q.low[k], c: q.close[k] })).filter(b => b.c != null) };
}
const istDayOf = t => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10);
const barAt = (bars, t) => { let b = null; for (const x of bars) { if (x.t < t) b = x; else break; } return b && t - b.t < 4 * 86400e3 ? b.c : null; };
const asiaToday = (bars, t) => { const d0 = Date.parse(new Date(t).toISOString().slice(0, 10) + 'T00:00:00Z'), prev = barAt(bars, d0), now = barAt(bars, t);
  return bars.some(b => b.t >= d0 && b.t < t) && prev && now ? now / prev - 1 : null; };
// prices came through, but none from today: that exchange has a holiday (asked from 7:30 am, half an hour after Hong Kong opens)
const notToday = (bars, t) => !!bars && bars.length > 0 && !bars.some(b => b.t >= Date.parse(new Date(t).toISOString().slice(0, 10) + 'T00:00:00Z') && b.t < t);
const pctOf = (a, b) => a && b ? (b / a - 1) * 100 : null;
// every real opening call, kept for good: { in: { day: [predicted %, actual %, direction 1/0/null, zone 1/0/null] }, us: {...} }. Only calls that were really shown; never the model's practice runs (29 Dec 2026)
function keepCalls(hist, k, log) { const h = hist[k] = hist[k] || {}; for (const [day, c] of Object.entries(log)) if (!h[day] && c.p != null && c.open != null && c.prev) h[day] = [+(c.p * 100).toFixed(3), +((c.open / c.prev - 1) * 100).toFixed(3), c.dirOk == null ? null : c.dirOk ? 1 : 0, c.inZone == null ? null : c.inZone ? 1 : 0]; }
function scoreCalls(h) { const days = Object.keys(h || {}).sort(), of = (l, i) => { const a = l.map(d => h[d][i]).filter(v => v != null); return [a.filter(v => v === 1).length, a.length]; }, r = days.slice(-20);
  return { n: days.length, since: days[0] || null, dir: of(days, 2), zone: of(days, 3), dir20: of(r, 2), zone20: of(r, 3), miss: days.length ? +(days.reduce((s, d) => s + Math.abs(h[d][1] - h[d][0]), 0) / days.length).toFixed(2) : null, flat: days.length ? +(days.reduce((s, d) => s + Math.abs(h[d][1]), 0) / days.length).toFixed(2) : null }; }      // miss: average distance from the real opening; flat: the same if we had always said "no change"
async function jobOutlook(env, t = Date.now()) {
  const p = istParts(t), min = p.h * 60 + p.mi, today = istDayOf(t);
  const tradingToday = !exHoliday('in', t) && p.wd >= 1 && p.wd <= 5;
  const morning = tradingToday && min >= 150 && min < 555, open = tradingToday && min >= 555 && min < 935, evening = !morning && !open;   // call 2:30–9:15 am · recap from 3:35 pm until the next call
  const d = await dbGet(env, ['outlook_model', 'outlook_log', 'outlook', 'outlook_log_us', 'outlook_calls']), M = d.outlook_model?.v, log = d.outlook_log?.v || {}, logU = d.outlook_log_us?.v || {}, calls = d.outlook_calls?.v || {}, had = JSON.stringify(calls);
  const H = {}, D = {};
  for (const s of OUT_H) try { H[s] = await ybars(s, '5d', '1h'); } catch (e) {}
  for (const s of OUT_D) try { D[s] = await ybars(s, '1mo', '1d'); } catch (e) {}
  const nb = D['^NSEI']?.bars || [];
  // score earlier calls: today's open after 9:20, the close and day range after 3:35
  for (const [day, c] of Object.entries(log)) {
    const bar = nb.find(b => istDayOf(b.t) === day); if (!bar) continue;
    if (c.open == null && (day < today || min >= 560)) { c.open = bar.o; const y = c.open / c.prev - 1; c.dirOk = Math.abs(y) < 0.001 ? null : Math.sign(y) === Math.sign(c.p); c.inZone = c.lo != null ? c.open >= c.lo && c.open <= c.hi : null; }
    if (c.close == null && (day < today || min >= 935)) { c.close = bar.c; c.dh = bar.h; c.dl = bar.l; c.vixOk = c.vlo != null ? bar.h <= c.vhi && bar.l >= c.vlo : null; }
  }
  const lastBefore = nb.filter(b => istDayOf(b.t) < today).at(-1), todayBar = nb.find(b => istDayOf(b.t) === today);
  const out = { at: t, day: today, mode: morning ? 'morning' : open ? 'open' : 'evening' };
  if (morning && lastBefore) {
    const prev = lastBefore.c, ref = Date.parse(istDayOf(lastBefore.t) + 'T10:00:00Z');       // the last Indian close, 3:30 pm IST
    const since = s => { const b = H[s]?.bars || []; const a = barAt(b, ref), z = barAt(b, t); return a && z ? z / a - 1 : null; };
    const f = { es: since('ES=F'), brent: since('BZ=F'), inr: since('INR=X'), nk: asiaToday(H['^N225']?.bars || [], t), hs: asiaToday(H['^HSI']?.bars || [], t) };
    const useB = min >= 420 && f.hs != null && f.nk != null, m = M && (useB ? M.B : M.A);
    let pr = null;
    if (m && m.feats.every(k => f[k] != null)) pr = m.w[0] + m.feats.reduce((a, k, i) => a + m.w[i + 1] * f[k], 0);
    const dayPct = (b) => { const x = b?.bars || []; return x.length >= 2 ? pctOf(x.at(-2).c, x.at(-1).c) : null; };
    const usDay = D['^GSPC']?.bars.at(-1) ? istDayOf(D['^GSPC'].bars.at(-1).t) : null;
    const cues = [
      ['S&P 500', 'close', dayPct(D['^GSPC']), 1], ['Nasdaq', 'close', dayPct(D['^IXIC']), 1], ['US futures', 'since our close', f.es != null ? f.es * 100 : null, 1],
      ['Nikkei', 'today', f.nk != null ? f.nk * 100 : null, 1], ['Hang Seng', 'today', f.hs != null ? f.hs * 100 : null, 1],
      ['Brent crude', 'since our close', f.brent != null ? f.brent * 100 : null, -1], ['USD / INR', 'since our close', f.inr != null ? f.inr * 100 : null, -1],
    ].map(([n, w, v, sgn]) => ({ n, w, v: v == null ? null : +v.toFixed(2), good: v == null || Math.abs(v) < 0.05 ? 0 : Math.sign(v) * sgn }));
    const have = cues.filter(c => c.v != null), pos = have.filter(c => c.good > 0).length, neg = have.filter(c => c.good < 0).length;
    const vix = D['^INDIAVIX']?.bars.at(-1)?.c, vprev = D['^INDIAVIX']?.bars.at(-2)?.c;
    const half = vix ? prev * vix / 100 / Math.sqrt(365) : null;
    const lean = pr == null ? (pos - neg >= 2 ? 1 : neg - pos >= 2 ? -1 : 0) : Math.abs(pr) < 0.001 ? 0 : Math.sign(pr);
    const size = pr == null ? '' : Math.abs(pr) >= 0.008 ? 'sharply ' : Math.abs(pr) >= 0.004 ? '' : 'slightly ';
    const head = lean === 0 ? 'Likely a flat start' : 'Likely a ' + size + (lean > 0 ? 'higher' : 'lower') + ' start';
    const words = c => c.n === 'Brent crude' ? (c.v < 0 ? 'crude softer' : 'crude up') : c.n === 'USD / INR' ? (c.v > 0 ? 'rupee weaker' : 'rupee firmer') :
      c.n === 'US futures' ? 'US futures ' + (c.v > 0 ? 'up' : 'down') : c.n + ' ' + (c.v > 0 ? 'up' : 'down');
    const drivers = have.filter(c => Math.abs(c.v) >= 0.1 && c.good === (lean || c.good)).sort((a, b) => Math.abs(b.v) - Math.abs(a.v)).slice(0, 2).map(words);
    Object.assign(out, {
      prev, prevDay: istDayOf(lastBefore.t), usDay, cues, pos, neg, n: have.length,
      lean, line: head + (drivers.length ? ': ' + drivers.join(', ') + '.' : '.'),
      pred: pr != null ? +(pr * 100).toFixed(2) : null, model: useB ? 'B' : 'A',
      zone: pr != null && useB ? [Math.round(prev * (1 + pr - M.k * m.sd)), Math.round(prev * (1 + pr + M.k * m.sd))] : null,
      early: !useB, shut: min >= 450 ? [['^N225', 'Japan'], ['^HSI', 'Hong Kong']].filter(([y]) => notToday(H[y]?.bars, t)).map(x => x[1]) : [],      // no zone without both: say which one has a holiday
      vix: vix ? { v: +vix.toFixed(2), c: vprev ? +(vix - vprev).toFixed(2) : null, lo: Math.round(prev - half), hi: Math.round(prev + half) } : null,
    });
    if (pr != null) log[today] = { ...(log[today] || {}), p: pr, prev, model: out.model, lo: out.zone?.[0] ?? null, hi: out.zone?.[1] ?? null, vlo: out.vix?.lo ?? null, vhi: out.vix?.hi ?? null };
  }
  // the session to sum up: today's once it has closed, else the last one before today
  const sIdx = nb.findLastIndex(b => istDayOf(b.t) < today || (istDayOf(b.t) === today && min >= 935)), sBar = sIdx > 0 ? nb[sIdx] : null, sPrev = sIdx > 0 ? nb[sIdx - 1] : null;
  if (sBar && sPrev) {
    const todayBar = sBar, lastBefore = sPrev, sDay = istDayOf(sBar.t);
    const c = log[sDay] || {}, vb = D['^INDIAVIX']?.bars || [];
    const vix = vb.at(-1)?.c, vprev = vb.at(-2)?.c;
    const chg = pctOf(lastBefore.c, todayBar.c), openChg = pctOf(lastBefore.c, todayBar.o);
    const how = v => Math.abs(v) < 0.1 ? 'flat' : (v > 0 ? 'higher' : 'lower');
    const R = { day: sDay, close: todayBar.c, prev: lastBefore.c, chg: chg != null ? +chg.toFixed(2) : null, open: todayBar.o, openChg: openChg != null ? +openChg.toFixed(2) : null,
      dh: todayBar.h, dl: todayBar.l, vix: vix ? { v: +vix.toFixed(2), c: vprev ? +(vix - vprev).toFixed(2) : null } : null,
      call: c.p != null ? { lo: c.lo, hi: c.hi, inZone: c.lo != null ? todayBar.o >= c.lo && todayBar.o <= c.hi : null, dirOk: Math.abs(openChg) < 0.1 ? null : Math.sign(openChg) === Math.sign(c.p),
        vlo: c.vlo, vhi: c.vhi, vixOk: c.vlo != null ? todayBar.h <= c.vhi && todayBar.l >= c.vlo : null } : null,
      line: 'Opened ' + how(openChg) + (c.p != null && c.lo != null ? (todayBar.o >= c.lo && todayBar.o <= c.hi ? ', inside the morning zone' : ', outside the morning zone') : '') +
        ', ' + (Math.abs(chg) < 0.1 ? 'and ended flat' : (Math.sign(chg) === Math.sign(openChg) || Math.abs(openChg) < 0.1 ? 'and ended ' : 'but ended ') + (chg > 0 ? 'up ' : 'down ') + Math.abs(chg).toFixed(2) + '%') + '.' };
    out.last = R; if (evening) Object.assign(out, R);   // out.last: the last session for the morning's 'yesterday' line
  }
  // ---- US half (New York time): the call from 3 am (Europe open) to the 9:30 am open, 'open' in the session, else the last session's recap
  try {
    const q = nyParts(t), nyToday = nyDayOf(t), usTrading = !exHoliday('us', t) && q.wd >= 1 && q.wd <= 5;
    const uCall = usTrading && q.m >= 180 && q.m < 570, uOpen = usTrading && q.m >= 570 && q.m < 965;
    const sb = D['^GSPC']?.bars || [], U = M?.U, us = { mode: uCall ? 'morning' : uOpen ? 'open' : 'evening' };
    // score earlier calls: the open after 9:35 am, the close and range after 4:05 pm
    for (const [day, c] of Object.entries(logU)) {
      const bar = sb.find(b => nyDayOf(b.t) === day); if (!bar) continue;
      if (c.open == null && (day < nyToday || q.m >= 575)) { c.open = bar.o; const y = c.open / c.prev - 1; c.dirOk = Math.abs(y) < 0.001 ? null : Math.sign(y) === Math.sign(c.p); c.inZone = c.lo != null ? c.open >= c.lo && c.open <= c.hi : null; }
      if (c.close == null && (day < nyToday || q.m >= 965)) { c.close = bar.c; c.vixOk = c.vlo != null ? bar.h <= c.vhi && bar.l >= c.vlo : null; }
    }
    const k = sb.findLastIndex(b => nyDayOf(b.t) < nyToday || (nyDayOf(b.t) === nyToday && q.m >= 965)), last = k > 0 ? sb[k] : null, lastPrev = k > 0 ? sb[k - 1] : null;
    const vx = D['^VIX']?.bars || [], vix = vx.at(-1)?.c, vprev = vx.at(-2)?.c;
    const idxPct = sym => { const b = D[sym]?.bars || [], i = b.findIndex(x => last && nyDayOf(x.t) === nyDayOf(last.t)); return i > 0 ? pctOf(b[i - 1].c, b[i].c) : null; };
    if (last && lastPrev) {
      const lDay = nyDayOf(last.t), c = logU[lDay] || {}, chg = pctOf(lastPrev.c, last.c), openChg = pctOf(lastPrev.c, last.o), nq = idxPct('^IXIC');
      us.last = { day: lDay, close: last.c, prev: lastPrev.c, chg: chg != null ? +chg.toFixed(2) : null, openChg: openChg != null ? +openChg.toFixed(2) : null, nasdaq: nq != null ? +nq.toFixed(2) : null,
        call: c.p != null ? { inZone: c.lo != null ? last.o >= c.lo && last.o <= c.hi : null, dirOk: Math.abs(openChg) < 0.05 ? null : Math.sign(openChg) === Math.sign(c.p) } : null };
    }
    if (uCall && last) {
      const prev = last.c, ref = nyAt(nyDayOf(last.t), 16);   // the last New York close, 4 pm
      const since = s => { const b = H[s]?.bars || []; const a = barAt(b, ref), z = barAt(b, t); return a && z ? z / a - 1 : null; };
      const f = { es: since('ES=F'), eu: asiaToday(H['^STOXX50E']?.bars || [], t), nk: asiaToday(H['^N225']?.bars || [], t) };
      let pr = null;
      if (U && f.es != null) pr = U.w[0] + U.feats.reduce((a, k2, i) => a + U.w[i + 1] * (f[k2] ?? 0), 0);
      const cues = [['S&P futures', 'since the close', f.es, 1], ['Europe', 'today', f.eu, 1], ['Nikkei', 'today', f.nk, 1]]
        .map(([n, w, v, sg]) => ({ n, w, v: v == null ? null : +(v * 100).toFixed(2), good: v == null || Math.abs(v) < 0.0005 ? 0 : Math.sign(v) * sg }));
      const lean = pr == null ? 0 : Math.abs(pr) < 0.0005 ? 0 : Math.sign(pr);
      const size = pr == null ? '' : Math.abs(pr) >= 0.006 ? 'sharply ' : Math.abs(pr) >= 0.002 ? '' : 'slightly ';
      const drv = cues.filter(x => x.v != null && Math.abs(x.v) >= 0.1 && x.good === (lean || x.good)).map(x => x.n === 'Europe' ? 'Europe ' + (x.v > 0 ? 'firmer' : 'weaker') : x.n + ' ' + (x.v > 0 ? 'up' : 'down')).slice(0, 2);
      const half = vix ? prev * vix / 100 / Math.sqrt(365) : null;
      Object.assign(us, { prev, cues, lean, pred: pr != null ? +(pr * 100).toFixed(2) : null,
        line: pr == null ? 'S&P futures not available yet.' : (lean === 0 ? 'Likely a flat open' : 'Likely a ' + size + (lean > 0 ? 'higher' : 'lower') + ' open') + (drv.length ? ': ' + drv.join(', ') + '.' : '.'),
        zone: pr != null ? [Math.round(prev * (1 + pr - M.k * U.sd)), Math.round(prev * (1 + pr + M.k * U.sd))] : null,
        vix: vix ? { v: +vix.toFixed(2), c: vprev ? +(vix - vprev).toFixed(2) : null, lo: Math.round(prev - half), hi: Math.round(prev + half) } : null });
      if (pr != null) logU[nyToday] = { ...(logU[nyToday] || {}), p: pr, prev, lo: us.zone[0], hi: us.zone[1], vlo: us.vix?.lo ?? null, vhi: us.vix?.hi ?? null };
    }
    keepCalls(calls, 'us', logU); us.score = scoreCalls(calls.us);
    const ud = Object.keys(logU).sort(); ud.slice(0, -40).forEach(x => delete logU[x]);
    const real = ud.filter(x => logU[x]?.open != null).slice(-20).map(x => ({ dirOk: logU[x].dirOk, inZone: logU[x].inZone }));
    const tr = (U?.back || []).slice(-(20 - real.length)).map(b => ({ dirOk: b.dirOk, inZone: b.inZone })).concat(real), dn = tr.filter(x => x.dirOk != null);
    us.track = { dir: [dn.filter(x => x.dirOk).length, dn.length], zone: [tr.filter(x => x.inZone).length, tr.filter(x => x.inZone != null).length], real: real.length };
    out.us = us;
    await dbPut(env, 'outlook_log_us', logU);
  } catch (e) { out.us = { mode: 'off', err: String(e.message || e).slice(0, 80) }; }
  // the track record: the last 20 scored mornings, topped up with the model's own backtest until there are 20 real ones
  keepCalls(calls, 'in', log); out.score = scoreCalls(calls.in); if (JSON.stringify(calls) !== had) await dbPut(env, 'outlook_calls', calls);
  const days = Object.keys(log).sort(); days.slice(0, -40).forEach(k => delete log[k]);
  const real = days.filter(k => log[k]?.open != null).slice(-20).map(k => ({ dirOk: log[k].dirOk, inZone: log[k].inZone, real: true }));
  const back = (M?.B?.back || []).slice(-(20 - real.length)).map(b => ({ dirOk: b.dirOk, inZone: b.inZone }));
  const tr = back.concat(real), dn = tr.filter(x => x.dirOk != null), zn = tr.filter(x => x.inZone != null);
  out.track = { dir: [dn.filter(x => x.dirOk).length, dn.length], zone: [zn.filter(x => x.inZone).length, zn.length], real: real.length };
  await dbPut(env, 'outlook_log', log);
  await dbPut(env, 'outlook', out);
  return out.mode + (out.pred != null ? ' pred ' + out.pred + '% (' + out.model + ')' : '') + ' · US ' + (out.us?.mode || '-') + (out.us?.pred != null ? ' pred ' + out.us.pred + '%' : '') + (out.us?.err ? ' err ' + out.us.err : '') + ' · track ' + out.track.dir.join('/') + ' dir, ' + out.track.zone.join('/') + ' zone' + (M ? '' : ' · no model yet');
}

async function runJob(env, job) {
  try { const note = job === 'news:Local' ? await jobLocal(env) : job === 'news:Watch' ? await jobWatch(env) : job === 'news:WatchUS' ? await jobWatch(env, true) : job === 'news:Bullion' ? await jobBullion(env) : job === 'tech' ? await jobTech(env) : job === 'news:Mood' ? await jobMood(env) : job.startsWith('news:') ? await jobNews(env, job.slice(5)) : job === 'env' ? await jobEnv(env) : job === 'metals' ? await jobMetals(env) : job === 'outlook' ? await jobOutlook(env) : job === 'judge' ? await jobJudge(env) : job === 'goldread' ? await jobGoldRead(env) : await jobPrices(env); await logRun(env, job, true, note); return note; }
  catch (e) { await logRun(env, job, false, e.message || e); return 'failed: ' + (e.message || e); }
}
async function tick(env, t = Date.now()) {
  const p = istParts(t), m = p.mi, jobs = [];
  if (marketWindow(t) || m % 20 === 0) jobs.push('prices');
  if (m % 10 === 0) jobs.push('env');
  if (m % 10 === 3) jobs.push('tech');                  // price figures: 10 stocks at a time, only those over 10 hours old
  if (m % 10 === 5 && (p.h >= 6 && p.h <= 19 || m === 5)) jobs.push('metals');
  if (m % 10 === 4 || m % 10 === 9) jobs.push('outlook');   // every 5 min; only does real work 2:30–9:15 am and 3:35–8 pm   // every 10 min from 6 am to 7 pm, else hourly
  const sec = { 1: 'Local', 2: 'India', 3: 'Watch', 4: 'World', 6: 'Markets', 7: 'WatchUS', 8: 'USMarkets', 9: 'Bullion', 0: 'Mood' }[m % 10];   // one news section every 2 minutes
  if (sec) jobs.push('news:' + sec);
  for (const j of jobs) await runJob(env, j);
}

/* ---------------- what the app reads ---------------- */
async function allTabs(env) {
  const d = await dbGet(env, ['sheet1', 'idx', 'env', 'news_India', 'news_World', 'news_Markets', 'news_USMarkets']);
  const E = d.env?.v || {};
  // Sheet1, with the airport reports in column R and a heartbeat in W2 (how the app tells a fresh copy from an old one)
  let main = null;
  if (d.sheet1) {
    main = d.sheet1.v.map(r => r.slice());
    const need = Math.max(main.length, (E.metar || []).length, 2);
    while (main.length < need) main.push([]);
    main.forEach(r => { while (r.length < 23) r.push(''); r[17] = ''; });
    (E.metar || []).forEach((l, i) => { main[i][17] = l; });
    main[0][22] = 'Heartbeat'; main[1][22] = istStamp(d.sheet1.at);
  }
  // News tab: A India, B World, C2 time, D Markets, E/F/G links, H US Markets, I its links
  const N = s => d['news_' + s]?.v || [];
  const newsAt = Math.max(0, ...['India', 'World', 'Markets', 'USMarkets'].map(s => d['news_' + s]?.at || 0));
  const news = [['India', 'World', 'Updated', 'Markets', 'India link', 'World link', 'Markets link', 'US Markets', 'US Markets link']];
  const T = (a, i) => a[i]?.text || '', L = (a, i) => a[i]?.link || '';
  for (let i = 0; i < KEEP; i++) news.push([T(N('India'), i), T(N('World'), i), i === 0 && newsAt ? istStamp(newsAt, false) : '', T(N('Markets'), i), L(N('India'), i), L(N('World'), i), L(N('Markets'), i), T(N('USMarkets'), i), L(N('USMarkets'), i)]);
  // AQI tab: A–D air quality, F–J airports, L–M settings, O–S indices
  const ap = E.airports || [], st = E.settings || [], ix = d.idx?.v || [];
  const n = Math.max(2, ap.length + 1, st.length + 1, ix.length);
  const aqi = [];
  for (let i = 0; i < n; i++) {
    const r = new Array(19).fill('');
    if (i === 0) { r.splice(0, 4, 'AQI', 'AQI station', 'AQI updated', 'AQI main'); r.splice(5, 5, 'Airport', 'Lat', 'Lon', 'Name', 'Report'); r.splice(11, 2, 'Setting', 'Value'); }
    if (i === 1 && E.aqi) r.splice(0, 4, ...E.aqi.slice(0, 4));
    if (i >= 1 && ap[i - 1]) r.splice(5, 5, ...ap[i - 1]);
    if (i >= 1 && st[i - 1]) r.splice(11, 2, ...st[i - 1]);
    if (ix[i]) r.splice(14, 5, ...ix[i]);
    aqi.push(r);
  }
  const ages = Object.fromEntries(Object.entries(d).map(([k, x]) => [k, Math.round((Date.now() - x.at) / 1000)]));
  return { at: Date.now(), ages, tabs: { [GID.main]: main, [GID.news]: news, [GID.aqi]: aqi } };
}

/* ---------------- settings & watchlist (shared by all your screens) ----------------
   Stored here instead of the sheet. Only trusted devices can read or change them (see security below). */
const DEFAULT_WATCH = { in: [], large: [], us: [] };   // the real list lives only in the database (edited in Settings), never in this public code
const SALT = 'desk-ticker:v1:';
async function sha(t) { const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SALT + t)); return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
/* ---------------- price timing: general, price-only figures for every stock in the portfolio list (no personal review stored) ---------------- */
const tickKey = s => String(s || '').toUpperCase().replace(/^(NSE|BSE|BOM|NASDAQ|NYSE|NYSEARCA):/, '').replace(/\.(NS|BO)$/, '').replace(/[^A-Z0-9&\-]/g, '').slice(0, 20);
// Yahoo's fundamentals need a session cookie and a "crumb"; both are kept for 6 hours
async function yahooSession(env, fresh) {
  const c = (await dbGet(env, ['ysess'])).ysess;
  if (!fresh && c && Date.now() - c.at < 6 * 3600e3 && c.v.crumb) return c.v;
  const r1 = await fetch('https://fc.yahoo.com/', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const cookie = (r1.headers.get('set-cookie') || '').split(/,(?=\s*\w+=)/).map(x => x.split(';')[0].trim()).filter(Boolean).join('; ');
  const r2 = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
  const crumb = (await r2.text()).trim();
  if (!r2.ok || !crumb || crumb.length > 40) throw new Error('no Yahoo session (' + r2.status + ')');
  const v = { cookie, crumb }; await dbPut(env, 'ysess', v); return v;
}
// what the brokers covering a stock say (Yahoo Finance: consensus counts and targets; recent calls by firm, mostly for US stocks)
function analysts(j, f, n) {
  const rt = ((j.recommendationTrend || {}).trend || []).find(x => x.period === '0m') || {};
  const c = ['strongBuy', 'buy', 'hold', 'sell', 'strongSell'].map(k => +rt[k] || 0), N = c.reduce((a, b) => a + b, 0);
  if (!N) return null;
  const calls = ((j.upgradeDowngradeHistory || {}).history || []).filter(h => h.firm && h.epochGradeDate * 1000 > Date.now() - 120 * 864e5).slice(0, 3)
    .map(h => ({ f: h.firm, g: h.toGrade || '', a: h.action || '', pt: isFinite(h.currentPriceTarget) && h.currentPriceTarget > 0 ? h.currentPriceTarget : null, t: h.epochGradeDate * 1000 }));
  return { c, n: N, mean: n(f.recommendationMean), tm: n(f.targetMeanPrice), th: n(f.targetHighPrice), tl: n(f.targetLowPrice), calls };
}
// the company's website domain (for the stock's icon in the app), e.g. 'https://www.example.com/' → 'example.com'; '' when Yahoo has none
const webDomain = u => { if (!u) return ''; try { return new URL(/^https?:/i.test(String(u || '')) ? u : 'https://' + u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } };
// the stock's own dates for the pop-up's Events tab (21 Dec 2026): next results, ex-dividend, dividend paid, last dividend; Yahoo's calendarEvents.
// Times are ms; er = results date(s) (two = a window), est = Yahoo marks the date as an estimate. Only what Yahoo gives; nothing made up.
function stockEvents(j, n) {
  const c = j.calendarEvents || {}, e = c.earnings || {}, ks = j.defaultKeyStatistics || {}, ms = x => { const v = n(x); return v != null && v > 0 ? v * 1000 : null; };
  const er = (e.earningsDate || []).map(ms).filter(Boolean).sort((a, b) => a - b).slice(0, 2);
  return { er, est: typeof e.isEarningsDateEstimate === 'boolean' ? e.isEarningsDateEstimate : null, exd: ms(c.exDividendDate), divd: ms(c.dividendDate),
    last: n(ks.lastDividendValue), lastAt: ms(ks.lastDividendDate) };
}
async function fundamentals(env, ys) {
  for (let k = 0; k < 2; k++) {
    const S = await yahooSession(env, k > 0);
    const r = await fetch('https://query2.finance.yahoo.com/v10/finance/quoteSummary/' + encodeURIComponent(ys) + '?modules=summaryDetail,financialData,defaultKeyStatistics,price,recommendationTrend,upgradeDowngradeHistory,assetProfile,calendarEvents&crumb=' + encodeURIComponent(S.crumb), { headers: { 'User-Agent': UA, Cookie: S.cookie } });
    if (r.status === 401 || r.status === 403) continue;            // session expired: get a new one and try once more
    if (!r.ok) throw new Error('fundamentals ' + r.status);
    const j = (await r.json()).quoteSummary.result[0], f = j.financialData || {}, sd = j.summaryDetail || {}, ks = j.defaultKeyStatistics || {}, pr = j.price || {};
    const n = x => x && x.raw != null && isFinite(x.raw) ? x.raw : null;
    return { pe: n(sd.trailingPE), fpe: n(sd.forwardPE), pb: n(ks.priceToBook), roe: n(f.returnOnEquity), de: n(f.debtToEquity) != null ? n(f.debtToEquity) / 100 : null,
      rev: n(f.revenueGrowth), margin: n(f.profitMargins), mcap: n(sd.marketCap) ?? n(pr.marketCap), div: n(sd.dividendYield), cur: pr.currency || sd.currency || '', sec: (j.assetProfile || {}).sector || '', web: webDomain((j.assetProfile || {}).website), an: analysts(j, f, n), ev: stockEvents(j, n), at: Date.now() };   // sec: Yahoo's sector, for the By sector slides
  }
  throw new Error('Yahoo session refused');
}
// daily: 50-day and 200-day averages, 14-day RSI, 5-session move, from a year of daily closes (Yahoo), for every stock in the list
// one short line on what is driving how the market sees a company, written from its own recent headlines (blank when there's no clear theme)
async function stockTheme(env, name, hl) {
  const prompt = 'Recent news headlines about ' + name + ':\n' + hl.map(h => '- ' + h.text).join('\n') +
    '\n\nIn at most 12 plain words, state the main theme in these headlines that is shaping how investors see ' + name + ' right now (e.g. "AI chip demand keeps orders strong"). ' +
    'Use only what the headlines say. No numbers, no prices, no advice, and do not say buy, sell or hold. If there is no clear theme, reply NONE. Reply with the line only.';
  let r;
  for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct']) {
    try { r = await env.AI.run(model, { messages: [{ role: 'system', content: 'You summarise news headlines faithfully. You never invent facts.' }, { role: 'user', content: prompt }], max_tokens: 40, temperature: 0.1 }); break; }
    catch (e) { r = null; }
  }
  if (!r) throw new Error('AI unavailable');
  const t = String(typeof r.response === 'string' ? r.response : '').split('\n')[0].replace(/^["'\s-]+|["'.\s]+$/g, '').replace(/\s+/g, ' ').trim();
  if (!t || /\bNONE\b/i.test(t) || /\b(buy|sell|hold|recommend)\b/i.test(t) || t.length < 8 || t.length > 90 || t.split(' ').length > 14) return '';
  return t[0].toUpperCase() + t.slice(1);
}
async function jobTech(env) {
  const cfg = await getCfg(env);
  const all = [...((cfg.watch || {}).in || []), ...((cfg.watch || {}).us || [])].filter(x => !/^INDEX/.test(x.sym));
  const want = all;
  const old = (await dbGet(env, ['tech'])).tech?.v || {}, out = { ...old }, now = Date.now(), notes = [];
  const stale = want.filter(x => { const o = old[tickKey(x.sym)]; return !o || !o.m || now - o.at > 10 * 3600e3 || !o.f || now - (o.f.at || 0) > 24 * 3600e3 || o.f.an === undefined || o.f.sec === undefined || o.f.web === undefined || o.f.ev === undefined; }).slice(0, 6);
  const hm = await dbGet(env, ['heads_in', 'heads_us']), heads = { ...(hm.heads_in?.v || {}), ...(hm.heads_us?.v || {}) };
  for (const x of stale) {
    const k = tickKey(x.sym), ys = yahooSym(x.sym);
    try {
      const r = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ys) + '?range=1y&interval=1d', { json: true })).chart.result[0];
      const c = ((r.indicators.quote[0] || {}).close || []).filter(v => v != null && isFinite(v));
      if (c.length < 60) throw new Error('only ' + c.length + ' days');
      const avg = n => c.length >= n ? c.slice(-n).reduce((a, b) => a + b, 0) / n : null;
      let g = 0, l = 0; for (let i = 1; i <= 14; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; } g /= 14; l /= 14;
      for (let i = 15; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * 13 + Math.max(d, 0)) / 14; l = (l * 13 + Math.max(-d, 0)) / 14; }
      const last = c[c.length - 1], cl0 = (r.indicators.quote[0] || {}).close || [], li = cl0.reduce((a, v, i) => v != null && isFinite(v) ? i : a, 0), md = new Date(r.timestamp[li] * 1000).toLocaleDateString('en-CA', { timeZone: (r.meta || {}).exchangeTimezoneName || 'Asia/Kolkata' });
      let fz = old[k] && old[k].f && old[k].f.an !== undefined && old[k].f.sec !== undefined && old[k].f.web !== undefined && old[k].f.ev !== undefined && now - (old[k].f.at || 0) < 24 * 3600e3 ? old[k].f : null, fnote = '';
      if (!fz) { try { fz = await fundamentals(env, ys); } catch (e) { fz = (old[k] && old[k].f) || null; fnote = ' (fundamentals: ' + String(e.message || e).slice(0, 30) + ')'; } }
      let th = old[k] && old[k].th && now - old[k].th.at < 24 * 3600e3 ? old[k].th : null;
      if (!th) { th = { text: '', at: now }; const hl = (heads[x.sym] || []).slice(0, 8);
        if (hl.length >= 2) try { th.text = await stockTheme(env, x.name || x.tick || x.sym, hl); } catch (e) { fnote += ' (theme: ' + String(e.message || e).slice(0, 20) + ')'; } }
      out[k] = { sma50: avg(50), sma200: avg(200), rsi: l === 0 ? 100 : 100 - 100 / (1 + g / l), chg5: c.length > 5 ? (last / c[c.length - 6] - 1) * 100 : null, hi: Math.max(...c), lo: Math.min(...c), hi52: (r.meta || {}).fiftyTwoWeekHigh ?? null, lo52: (r.meta || {}).fiftyTwoWeekLow ?? null, last, days: c.length, at: now, f: fz, th,
        m: c.slice(-22).map(v => +v.toFixed(2)), md };      // a month of daily closes for the stock slides, and the date of the last one
      notes.push(k + ' ok' + fnote);
    } catch (e) { notes.push(k + ' failed: ' + String(e.message || e).slice(0, 40)); }
  }
  Object.keys(out).forEach(k => { if (k !== '_mkt' && !want.some(x => tickKey(x.sym) === k)) delete out[k]; });   // drop stocks no longer in the list
  // each market's own P/E, so a stock's P/E is judged against its market (Nifty 50 / S&P 500 index funds on Yahoo); once a day, keeps the last good value
  const om = old._mkt || {}, mk = { ...om };
  for (const [m, list] of [['in', ['NIFTYBEES.NS', 'SETFNIF50.NS']], ['us', ['SPY', 'VOO']]]) {
    if (om[m] && now - om[m].at < 24 * 3600e3) continue;
    for (const ys of list) {
      try { const f = await fundamentals(env, ys); if (f.pe > 5 && f.pe < 80) { mk[m] = { pe: +f.pe.toFixed(2), at: now, src: ys }; break; } notes.push('mkt ' + ys + ' no P/E'); }
      catch (e) { notes.push('mkt ' + ys + ': ' + String(e.message || e).slice(0, 30)); }
    }
  }
  // India VIX: about a month of daily closes for the Market mood dial (every 3 hours; keeps the last good copy)
  if (!om.vix || now - om.vix.at > 3 * 3600e3) try { const b = (await ybars('^INDIAVIX', '1mo', '1d')).bars.map(x => [istDayOf(x.t), +x.c.toFixed(2)]); if (b.length > 9) mk.vix = { at: now, d: b }; else notes.push('vix only ' + b.length + ' days'); }
  catch (e) { notes.push('vix: ' + String(e.message || e).slice(0, 30)); }
  out._mkt = mk; notes.push('market P/E in ' + (mk.in ? mk.in.pe : '-') + ' us ' + (mk.us ? mk.us.pe : '-'));
  await dbPut(env, 'tech', out);
  // counts only (no names) for the live check: how many stocks have dates for the Events tab
  try { const day = 864e5, ev = want.map(x => (out[tickKey(x.sym)] || {}).f).filter(f => f && f.ev).map(f => f.ev), up = t => t && t > now - day;
    await logRun(env, 'events', true, 'checked ' + ev.length + '/' + want.length + ' · results ahead ' + ev.filter(e => up(e.er[e.er.length - 1])).length + ' (estimate ' + ev.filter(e => up(e.er[e.er.length - 1]) && e.est).length + ', window ' + ev.filter(e => e.er.length > 1).length + ')' +
      ' · ex-dividend ahead ' + ev.filter(e => up(e.exd)).length + ' · dividend paid ahead ' + ev.filter(e => up(e.divd)).length + ' · last dividend known ' + ev.filter(e => e.last).length +
      ' · results dates within 120 d ' + ev.filter(e => up(e.er[0]) && e.er[0] - now < 120 * day).length + ' · stale (past) results dates ' + ev.filter(e => e.er.length && !up(e.er[e.er.length - 1])).length); } catch (e) {}
  return want.length + ' stocks, ' + stale.length + ' refreshed' + (notes.length ? ': ' + notes.join(', ') : '');
}
async function getCfg(env) {
  const d = await dbGet(env, ['cfg', 'env']);
  if (d.cfg) {
    const c = d.cfg.v;
    if (Object.keys(c.settings || {}).some(k => /^Home /.test(k))) { Object.keys(c.settings).filter(k => /^Home /.test(k)).forEach(k => delete c.settings[k]); await dbPut(env, 'cfg', c); }   // location is per device now
    if (c.watch && c.watch.large && c.watch.large.length) { c.watch = cleanWatch(c.watch); c.at = Date.now(); await dbPut(env, 'cfg', c); }   // fold the old large-caps list into the one Indian watchlist
    return c;
  }
  const fromSheet = Object.fromEntries(((d.env?.v || {}).settings || []).map(([k, v]) => [k, v]));   // first time: copy the sheet's Settings tab
  const cfg = { settings: fromSheet, watch: cleanWatch(DEFAULT_WATCH), pin: null, fails: 0, lockUntil: 0, at: Date.now() };
  await dbPut(env, 'cfg', cfg);
  return cfg;
}
const SETTING_KEYS = /^(Seconds per slide|Show .+ slide|Currency [123]|Night clock (starts|ends)|Reminder (morning|midday|evening|weekends|photo|strip))$/;
// saved cities (⚙ Settings → Location, 21 Dec 2026): one list for all of Shivam's screens; each screen still picks its own place
function cleanPlaces(a) {
  const out = [];
  (Array.isArray(a) ? a : []).forEach(x => {
    const lat = +(x && x.lat), lon = +(x && x.lon);
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
    const name = String(x.name || '').trim().slice(0, 60); if (!name) return;
    if (out.some(y => Math.abs(y.lat - lat) < 0.03 && Math.abs(y.lon - lon) < 0.03)) return;   // same place twice
    out.push({ name, city: String(x.city || '').trim().slice(0, 40), lat: +lat.toFixed(3), lon: +lon.toFixed(3) });
  });
  return out.slice(0, 12);
}
function cleanWatch(w) {
  const one = x => x && typeof x.sym === 'string' && /^[A-Z]+:[A-Z0-9&._\-]{1,20}$/.test(x.sym) ? {
    sym: x.sym, name: String(x.name || x.sym.split(':')[1]).slice(0, 40), tick: String(x.tick || x.sym.split(':')[1]).slice(0, 20),
    ...(x.dom && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(x.dom) ? { dom: x.dom } : {}) } : null;
  const list = l => (Array.isArray(l) ? l : []).map(one).filter(Boolean).filter((x, i, a) => a.findIndex(y => y.sym === x.sym) === i).slice(0, 60);
  return { in: list([...(Array.isArray(w.in) ? w.in : []), ...(Array.isArray(w.large) ? w.large : [])]), large: [], us: list(w.us) };   // one Indian list
}
/* ---------------- security: PIN, trusted devices, who may call the server (Dec 2026) ----------------
   The PIN is never stored: only a salted HMAC of it, keyed with PIN_PEPPER (a Cloudflare secret, not in this repo).
   Each unlocked device gets a random key; only its SHA-256 is kept here, so removing a device cuts it off at once.
   Wrong PINs: 5 tries, then a lock of 15 min that doubles each time (30, 60 … up to 24 h). */
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const rnd = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
// HMAC-SHA256 keyed with PIN_PEPPER (kept only in Cloudflare) over a random salt + the PIN. Without the pepper a copied database is useless.
// (3 Dec: a slowed-down PBKDF2 hash ran past the free plan's 10 ms of CPU per request, so the unlock failed.)
async function pinHash(env, pin, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.PIN_PEPPER || 'no-pepper'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(salt + ':' + pin)));
}
const okNewPin = p => /^\d{6,8}$/.test(String(p || ''));
async function pinMatches(env, cfg, pin) {
  pin = String(pin || '');
  if (cfg.pin2) return cfg.pin2.a === 'hmac' && (await pinHash(env, pin, cfg.pin2.s)) === cfg.pin2.h;
  if (cfg.pin) return (await sha(pin)) === cfg.pin;               // the old 4–8 digit PIN, only good for choosing the new one
  return false;
}
async function setPin(env, cfg, pin) { const s = rnd(16); cfg.pin2 = { a: 'hmac', s, h: await pinHash(env, pin, s), at: Date.now() }; delete cfg.pin; }
// "Forgot PIN": only the GitHub workflow pin-reset.yml (with the checks' key) can clear it; the next device to unlock chooses a new one.
// Every unlocked device is signed out too, so nobody keeps access with the old PIN.
async function resetPin(env) {
  const cfg = await getCfg(env); delete cfg.pin; delete cfg.pin2; cfg.fails = 0; cfg.lockLevel = 0; cfg.lockUntil = 0; cfg.resetAt = Date.now();
  await dbPut(env, 'cfg', cfg); await dbPut(env, 'devices', []);
  return { ok: true, note: 'PIN cleared and all devices signed out. Unlock a device within 30 minutes to choose the new PIN.' };
}
const pinState = cfg => ({ pin: cfg.pin2 ? (cfg.pin2.a || 'pbkdf2-old') : cfg.pin ? 'old-4digit' : 'none', fails: cfg.fails || 0, locked: (cfg.lockUntil || 0) > Date.now() });
const lockMsg = t => 'Too many wrong PINs. Try again after ' + istStamp(t).slice(11, 16) + '.';
async function wrongPin(env, cfg) {
  cfg.fails = (cfg.fails || 0) + 1;
  if (cfg.fails >= 5) { cfg.lockLevel = (cfg.lockLevel || 0) + 1; cfg.lockUntil = Date.now() + Math.min(15 * 60e3 * 2 ** (cfg.lockLevel - 1), 24 * 3600e3); cfg.fails = 0; }
  await dbPut(env, 'cfg', cfg);
  return cfg.lockUntil > Date.now() ? [429, { error: lockMsg(cfg.lockUntil) }] : [403, { error: 'wrong-pin', left: 5 - cfg.fails }];
}
async function getDevices(env) { return (await dbGet(env, ['devices'])).devices?.v || []; }
// who is calling: a trusted device (its key), the automatic checks (CI_KEY), or nobody
async function whoIs(env, req) {
  const key = req.headers.get('X-Desk-Key') || '';
  if (!/^[a-f0-9]{32,128}$/.test(key)) return null;
  if (env.CI_KEY && key === env.CI_KEY) return { id: 'ci', name: 'Automatic check' };
  const h = await sha256(key), list = await getDevices(env), d = list.find(x => x.h === h);
  if (!d) return null;
  if (Date.now() - (d.seen || 0) > 3600e3) { d.seen = Date.now(); await dbPut(env, 'devices', list); }   // "last seen", at most hourly
  return d;
}
async function unlock(env, body) {
  const cfg = await getCfg(env);
  if (cfg.lockUntil > Date.now()) return [429, { error: lockMsg(cfg.lockUntil) }];
  const fresh = !cfg.pin && !cfg.pin2;
  if (fresh && cfg.resetAt && Date.now() - cfg.resetAt > 30 * 60e3) return [403, { error: 'The PIN was reset more than 30 minutes ago. Run the PIN reset again, then unlock.' }];
  if (!fresh && !(await pinMatches(env, cfg, body.pin))) return wrongPin(env, cfg);
  if (fresh || !cfg.pin2) {                                         // no PIN yet, or still the old short one: choose a 6-digit PIN first
    if (!okNewPin(body.newPin)) return [200, { needNewPin: true }];
    await setPin(env, cfg, String(body.newPin));
  }
  cfg.fails = 0; cfg.lockLevel = 0; cfg.lockUntil = 0;
  await dbPut(env, 'cfg', cfg);
  const key = rnd(32), list = await getDevices(env);
  const d = { id: rnd(6), h: await sha256(key), name: String(body.name || 'Device').replace(/[^\w .()\-·]/g, '').slice(0, 40) || 'Device', added: Date.now(), seen: Date.now() };
  list.push(d); await dbPut(env, 'devices', list.slice(-20));
  return [200, { ok: true, key, id: d.id }];
}
async function devicesApi(env, me, body) {
  let list = await getDevices(env);
  if (body.remove) list = list.filter(x => x.id !== body.remove);
  if (body.removeOthers) list = list.filter(x => x.id === me.id);
  if (body.remove || body.removeOthers) await dbPut(env, 'devices', list);
  if (body.newPin) {                                                 // change PIN: needs the current one
    const cfg = await getCfg(env);
    if (cfg.lockUntil > Date.now()) return [429, { error: lockMsg(cfg.lockUntil) }];
    if (!(await pinMatches(env, cfg, body.pin))) return wrongPin(env, cfg);
    if (!okNewPin(body.newPin)) return [400, { error: 'The new PIN needs 6 to 8 digits.' }];
    await setPin(env, cfg, String(body.newPin)); cfg.fails = 0; cfg.lockLevel = 0; await dbPut(env, 'cfg', cfg);
  }
  return [200, { me: me.id, devices: list.map(x => ({ id: x.id, name: x.name, added: x.added, seen: x.seen })) }];
}
async function saveSettings(env, body) {
  const cfg = await getCfg(env);
  if (body.set && typeof body.set === 'object') Object.entries(body.set).forEach(([k, v]) => {
    if (!SETTING_KEYS.test(k)) return;
    if (v === null) delete cfg.settings[k]; else cfg.settings[k] = String(v).slice(0, 60);
  });
  if (body.watch) cfg.watch = cleanWatch(body.watch);
  if (Array.isArray(body.places)) cfg.places = cleanPlaces(body.places);
  cfg.at = Date.now();
  await dbPut(env, 'cfg', cfg);
  return [200, { ok: true, settings: cfg.settings, watch: cfg.watch, places: cfg.places || [], at: cfg.at }];
}
// my week (31 Dec 2026): goals and tasks for one week (Monday to Sunday), plus a short record of past weeks. Private like the vision board.
// 'wk' = { start, goals: [{ id, t }], tasks: [{ id, g, t, d, s }], past: [...], prev }; d = day 0 to 6, s = 0 to do, 1 doing, 2 done.
// A task on several days is one task per day with the same r; the ones that come back every week are kept in rep: [{ id: r, t, g, m, k }], m = days as bits (Monday = 1).
// Screens send small steps, not the whole week, so two screens can't wipe each other's changes.
const WK_ID = /^[a-z0-9]{6,16}$/, WK_MON = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && new Date(x + 'T00:00:00Z').getUTCDay() === 1, wkInt = (v, n) => Number.isInteger(v) && v >= 0 && v <= n;
const wkTxt = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
// changes Google still has to hear about once the task itself has left the week; they wait 20 seconds so Undo can take them back
const wkOut = (w, op, x) => { w.out = [...(w.out || []).filter(q => q.id !== x.id), { op, id: x.id, gid: x.gid, b: x.b, at: Date.now() }].slice(-60); };
function wkStep(w, o) {                 // one step; returns a message when it can't be done
  const T = w.tasks, G = w.goals, R = w.rep || (w.rep = []);
  if (o.op === 'begin') { if (!WK_MON(o.start)) return 'bad week'; if (!w.start || (!T.length && !G.length && !R.length)) w.start = o.start; return; }
  if (o.op === 'goal') { if (!WK_ID.test(o.id)) return 'bad goal'; const t = wkTxt(o.t, 40), g = G.find(x => x.id === o.id); if (!t) return 'A goal needs a name.'; if (g) g.t = t; else { if (G.length >= 5) return 'Five goals is the most for one week.'; G.push({ id: o.id, t }); } return; }
  if (o.op === 'delgoal') { w.goals = G.filter(x => x.id !== o.id); [...T, ...R].forEach(x => { if (x.g === o.id) x.g = ''; }); return; }
  if (o.op === 'rep') { const t = wkTxt(o.t, 60), n = m => m.toString(2).split('1').length - 1; if (!WK_ID.test(o.id) || !wkInt(o.m, 127) || !o.m) return 'bad days'; if (!t) return 'Type the task first.';
    if (R.reduce((a, x) => a + (x.id === o.id ? 0 : n(x.m)), n(o.m)) > 40) return 'Weekly tasks can fill forty places at most.';
    let x = R.find(q => q.id === o.id); if (!x) R.push(x = { id: o.id }); x.t = t; x.g = G.some(g => g.id === o.g) ? o.g : ''; x.m = o.m; if (typeof o.k === 'boolean') x.k = o.k; return; }
  if (o.op === 'delrep') { w.rep = R.filter(x => x.id !== o.id); return; }
  if (o.op === 'task') { if (!WK_ID.test(o.id)) return 'bad task'; let x = T.find(y => y.id === o.id); const t = o.t === undefined ? (x ? x.t : '') : wkTxt(o.t, 60); if (!t) return 'Type the task first.';
    if (!x) { if (T.length >= 40) return 'Forty tasks is the most for one week.'; x = { id: o.id, g: '', t, d: 0, s: 0 }; const z = (w.out || []).find(q => q.id === o.id); if (z) { x.gid = z.gid; x.b = z.b; w.out = w.out.filter(q => q !== z); } T.push(x); }      // Undo of a delete: it is still the same Google task
    x.t = t; if (o.g !== undefined) x.g = G.some(g => g.id === o.g) ? o.g : ''; if (wkInt(o.d, 6)) x.d = o.d; if (wkInt(o.s, 2)) x.s = o.s; if (WK_ID.test(o.r)) x.r = o.r;
    if (typeof o.k === 'boolean') { if (!o.k && x.gid) { wkOut(w, 'del', x); delete x.gid; delete x.b; } x.k = o.k; } return; }
  if (o.op === 'deltask') { const x = T.find(q => q.id === o.id); if (x && x.gid) wkOut(w, 'del', x); w.tasks = T.filter(q => q !== x); return; }
  if (o.op === 'review') {               // close the week: every unfinished task goes to next week (0), was done (1) or is dropped (2)
    if (w.start !== o.from || !WK_MON(o.start) || o.start <= w.start) return 'This week was already reviewed.';
    const to = o.to || {}, day = wkInt(o.day, 6) ? o.day : 0, how = x => x.s === 2 ? 1 : R.some(q => q.id === x.r) ? (to[x.id] === 1 ? 1 : 2) : wkInt(to[x.id], 2) ? to[x.id] : 0, n = k => T.filter(x => how(x) === k).length, used = G.filter(g => T.some(x => x.g === g.id));
    const rec = { start: w.start, plan: T.length, done: n(1), moved: n(0), dropped: n(2), goals: used.length, reached: used.filter(g => T.every(x => x.g !== g.id || how(x) === 1)).length };
    w.prev = { at: Date.now(), start: w.start, goals: G, tasks: T }; T.forEach(x => { if (x.gid && x.s < 2 && how(x)) wkOut(w, how(x) === 1 ? 'done' : 'del', x); });
    if (T.length) w.past = [...w.past.filter(x => x.start !== rec.start), rec].slice(-52);
    const moved = T.filter(x => how(x) === 0), keep = Array.isArray(o.keep) ? o.keep : [];
    w.goals = G.filter(g => keep.includes(g.id) || moved.some(x => x.g === g.id) || R.some(x => x.g === g.id)).map(g => ({ ...g })); w.tasks = moved.map(x => ({ ...x, d: x.r ? Math.max(day, x.d) : day, s: 0 }));
    for (const q of R) for (let d = day; d < 7; d++) if (q.m >> d & 1) w.tasks.push({ id: rnd(5), g: q.g, t: q.t, d, s: 0, r: q.id, ...(typeof q.k === 'boolean' ? { k: q.k } : {}) });      // the weekly ones come back on their days
    w.start = o.start; return; }
  if (o.op === 'unreview') { const p = w.prev; if (!p || Date.now() - p.at > 15 * 60e3) return 'It’s too late to undo that.'; w.past = w.past.filter(x => x.start !== p.start); w.start = p.start; w.goals = p.goals; w.tasks = p.tasks; w.out = (w.out || []).filter(q => !p.tasks.some(x => x.id === q.id)); T.forEach(x => { if (x.gid && !p.tasks.some(y => y.id === x.id)) wkOut(w, 'del', x); }); delete w.prev; return; }
  return 'unknown step';
}
const wkRead = async env => { const d = (await dbGet(env, ['wk'])).wk; return { w: { start: null, goals: [], tasks: [], past: [], ...(d?.v || {}) }, at: d?.at || 0 }; };
// saved only if nobody else saved in between; returns the new time, or 0 (then read again and repeat)
async function wkWrite(env, w, at) {
  const now = Math.max(Date.now(), at + 1), v = JSON.stringify(w);
  const q = at ? await env.DB.prepare("UPDATE kv SET v = ?, at = ? WHERE k = 'wk' AND at = ?").bind(v, now, at).run() : await env.DB.prepare("INSERT OR IGNORE INTO kv (k, v, at) VALUES ('wk', ?, ?)").bind(v, now).run();
  return q.meta && q.meta.changes ? now : 0;
}
async function weekApi(env, body, ctx) {
  const on = !!(await dbGet(env, ['g'])).g?.v?.rt, show = (w, at) => ({ start: w.start, goals: w.goals, tasks: w.tasks.map(x => ({ id: x.id, g: x.g, t: x.t, d: x.d, s: x.s, ...(x.r ? { r: x.r } : {}), k: on && x.k !== false })), rep: (w.rep || []).map(x => ({ id: x.id, t: x.t, g: x.g, m: x.m, k: on && x.k !== false })), past: w.past, google: on, at });
  if (!body) { const { w, at } = await wkRead(env); return [200, show(w, at)]; }
  if (!Array.isArray(body.ops) || !body.ops.length || body.ops.length > 60) return [400, { error: 'Nothing to save.' }];
  for (let n = 0; n < 6; n++) {
    const { w, at } = await wkRead(env), old = JSON.parse(JSON.stringify(w));
    for (const o of body.ops) { const e = wkStep(w, o || {}); if (e) return [400, { error: e, week: show(old, at) }]; }
    if (w.prev && Date.now() - w.prev.at > 15 * 60e3) delete w.prev;
    if (on) w.tasks.forEach(x => { if (x.k === undefined) x.k = true; });      // added on a screen that didn't know about the connection yet: it goes to Google like any other
    const t = await wkWrite(env, w, at); if (!t) continue;
    if (on && ctx) ctx.waitUntil(gSync(env).catch(() => {}));
    return [200, show(w, t)];
  }
  return [409, { error: 'Two screens saved at once. Try again.' }];
}
/* ---------------- Google Tasks (31 Dec 2026) ----------------
   Connected from Settings with Google's own sign-in page. Google only offers "all your tasks", so the one-list limit is kept here: nothing outside the list
   "My week" is ever read or changed. The lasting key is stored encrypted (AES-GCM, key made from PIN_PEPPER) and is cancelled at Google on Disconnect.
   Needs two Cloudflare secrets from GitHub: GOOGLE_ID and GOOGLE_SECRET. Google Tasks shares only the day of a task, not its time. */
const G_LIST = 'My week', G_API = 'https://tasks.googleapis.com/tasks/v1', gBack = u => u.origin + '/v2/google/back';
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))), unb64 = t => Uint8Array.from(atob(t), c => c.charCodeAt(0));
const gKey = async env => crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', new TextEncoder().encode('google:' + (env.PIN_PEPPER || ''))), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function gSeal(env, t) { const iv = crypto.getRandomValues(new Uint8Array(12)); return b64(iv) + '.' + b64(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await gKey(env), new TextEncoder().encode(t))); }
async function gOpen(env, t) { const [iv, d] = t.split('.').map(unb64); return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await gKey(env), d)); }
const gGet = async env => (await dbGet(env, ['g'])).g?.v || null, gForm = o => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
async function gState(env) { const g = await gGet(env); return { ready: !!(env.GOOGLE_ID && env.GOOGLE_SECRET), on: !!g?.rt, email: g?.email || '', at: g?.at || 0, err: g?.err || '', why: g?.err ? g.why || '' : '' }; }
async function gStart(env, u) {
  if (!env.GOOGLE_ID || !env.GOOGLE_SECRET) return [400, { error: 'Google isn’t set up for Desk Ticker yet.' }];
  const st = rnd(24); await dbPut(env, 'g_state', { h: await sha256(st), at: Date.now() });
  return [200, { url: 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: env.GOOGLE_ID, redirect_uri: gBack(u), response_type: 'code', scope: 'openid email https://www.googleapis.com/auth/tasks', access_type: 'offline', prompt: 'consent', state: st }) }];
}
const gPage = (t, p, ok) => new Response(`<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#e4f1ff;color:#0f2036;font:600 17px/1.5 -apple-system,Arial,sans-serif"><main style="max-width:420px;padding:28px;text-align:center"><svg width="64" height="64" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="${ok ? '#0f9d6b' : '#be123c'}"/><path d="${ok ? 'M7 12.5l3.5 3.5 6.500-7.500' : 'M8 8l8 8M16 8l-8 8'}" fill="none" stroke="#fff" stroke-width="2.500"/></svg><h1 style="font-size:24px;margin:14px 0 6px">${t}</h1><p style="margin:0">${p}</p></main></body></html>`, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' } });
async function gReturn(env, u, ctx) {
  const st = u.searchParams.get('state') || '', code = u.searchParams.get('code'), d = (await dbGet(env, ['g_state'])).g_state?.v;
  if (!d || !d.h || !/^[a-f0-9]{48}$/.test(st) || d.h !== await sha256(st) || Date.now() - d.at > 10 * 60e3) return gPage('That link has expired', 'Go back to Desk Ticker and tap Connect again.');
  await dbPut(env, 'g_state', {});                                    // works once
  if (!code) return gPage('Not connected', 'Nothing was changed. You can close this page.');
  const r = await fetch('https://oauth2.googleapis.com/token', gForm({ code, client_id: env.GOOGLE_ID, client_secret: env.GOOGLE_SECRET, redirect_uri: gBack(u), grant_type: 'authorization_code' })), j = await r.json().catch(() => ({}));
  if (!r.ok || !j.refresh_token) return gPage('Google didn’t finish', 'Go back to Desk Ticker and tap Connect again.');
  if (!String(j.scope || '').split(' ').includes('https://www.googleapis.com/auth/tasks')) { fetch('https://oauth2.googleapis.com/revoke', gForm({ token: j.refresh_token })).catch(() => {}); return gPage('One box was missed', 'Tap Connect again and tick the box for your tasks on Google’s page.'); }
  let email = ''; try { email = String(JSON.parse(atob(j.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).email || '').slice(0, 80); } catch (e) {}
  await dbPut(env, 'g', { rt: await gSeal(env, j.refresh_token), tk: await gSeal(env, j.access_token), exp: Date.now() + (j.expires_in - 120) * 1000, email, list: '', at: 0, err: '' });
  for (let n = 0; n < 6; n++) { const { w, at } = await wkRead(env); w.tasks.forEach(x => { x.k = true; delete x.gid; delete x.b; }); (w.rep || []).forEach(x => { x.k = true; }); w.out = []; if (await wkWrite(env, w, at)) break; }      // this week's tasks go along; saved even when empty, so every screen hears of the connection
  if (ctx) ctx.waitUntil(gSync(env).catch(() => {}));
  return gPage('Google Tasks is connected', 'Close this page and go back to Desk Ticker.', true);
}
async function gOff(env, keep) {
  const g = await gGet(env); if (g?.rt) { try { await fetch('https://oauth2.googleapis.com/revoke', gForm({ token: await gOpen(env, g.rt) })); } catch (e) {} }
  await env.DB.prepare("DELETE FROM kv WHERE k IN ('g', 'g_state')").bind().run();
  for (let n = 0; n < 6; n++) { const { w, at } = await wkRead(env); if (!at) break; if (!keep) { w.tasks = w.tasks.filter(x => !x.k); w.rep = (w.rep || []).filter(x => x.k === false); } (w.rep || []).forEach(x => { delete x.k; }); w.tasks.forEach(x => { delete x.k; delete x.gid; delete x.b; }); w.out = []; if (await wkWrite(env, w, at)) break; }
}
async function gToken(env, g) {
  if (g.tk && g.exp > Date.now()) return gOpen(env, g.tk);
  const r = await fetch('https://oauth2.googleapis.com/token', gForm({ refresh_token: await gOpen(env, g.rt), client_id: env.GOOGLE_ID, client_secret: env.GOOGLE_SECRET, grant_type: 'refresh_token' })), j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error === 'invalid_grant' ? 'signin' : 'google ' + r.status);
  g.tk = await gSeal(env, j.access_token); g.exp = Date.now() + (j.expires_in - 120) * 1000; return j.access_token;
}
const gDay = (start, d) => new Date(Date.parse(start + 'T00:00:00Z') + d * 864e5).toISOString().slice(0, 10);
// why Google refused, as a short code for Settings (never task text): 'api' = the Tasks service is switched off in the Google project
async function gWhy(r) { const j = await r.json().catch(() => ({})), e = j.error || {}, c = String(e.errors?.[0]?.reason || e.status || '').replace(/[^A-Za-z_]/g, '').slice(0, 40), x = new Error('google ' + r.status);
  x.why = r.status + (c ? ' ' + c : ''); x.api = r.status === 403 && (/accessNotConfigured/.test(c) || JSON.stringify(e.details || '').includes('SERVICE_DISABLED')); return x; }
// the list at Google in day order (its phone widget follows that order): which open tasks to move, and after which one. Only the ones out of place;
// tasks on the same day keep the order they have there, new ones go last. late to soon, no date at the end
function gMoves(L, news = []) {
  const open = L.filter(q => q.status !== 'completed' && !q.deleted && !q.parent && q.position).sort((a, b) => a.position < b.position ? -1 : a.position > b.position ? 1 : 0), day = q => q.due ? q.due.slice(0, 10) : '9999', nw = q => news.indexOf(q.id);
  const want = open.map((q, i) => ({ q, i })).sort((a, b) => day(a.q) < day(b.q) ? -1 : day(a.q) > day(b.q) ? 1 : nw(a.q) < 0 && nw(b.q) < 0 ? a.i - b.i : nw(a.q) - nw(b.q)), best = [], from = [];
  want.forEach((x, i) => { best[i] = 1; from[i] = -1; for (let j = 0; j < i; j++) if (want[j].i < x.i && best[j] + 1 > best[i]) { best[i] = best[j] + 1; from[i] = j; } });
  const stay = new Set(); let k = best.indexOf(Math.max(0, ...best)); while (k >= 0) { stay.add(k); k = from[k]; }
  return { sig: open.map(q => q.id + day(q)).join(), moves: want.flatMap((x, i) => stay.has(i) ? [] : [[x.q.id, i ? want[i - 1].q.id : '']]) };
}
async function gSync(env) {
  const g = await gGet(env); if (!g?.rt || !env.GOOGLE_ID) return 'off';
  const now = Date.now(), lock = await env.DB.prepare("INSERT INTO kv (k, v, at) VALUES ('g_lock', '1', ?) ON CONFLICT(k) DO UPDATE SET at = excluded.at WHERE kv.at < ?").bind(now, now - 45e3).run();
  if (!(lock.meta && lock.meta.changes)) return 'busy';
  let calls = 0, note = 'ok', again = false, moved = false; const news = [];
  try {
    const tk = await gToken(env, g), api = async (m, p, b) => { calls++; const r = await fetch(G_API + p, { method: m, headers: { Authorization: 'Bearer ' + tk, ...(b ? { 'Content-Type': 'application/json' } : {}) }, ...(b ? { body: JSON.stringify(b) } : {}) }); if (r.status === 404 || r.status === 410) return null; if (r.status === 401) { g.exp = 0; throw new Error('google 401'); } if (!r.ok) throw await gWhy(r); return r.status === 204 ? {} : r.json(); };
    const pull = async () => { const L = []; let pg = '', n = 0; do { const j = await api('GET', '/lists/' + encodeURIComponent(g.list) + '/tasks?maxResults=100&showCompleted=true&showHidden=true' + (pg ? '&pageToken=' + encodeURIComponent(pg) : '')); if (!j) return null; L.push(...(j.items || [])); pg = j.nextPageToken || ''; } while (pg && ++n < 6); return { L, all: !pg }; };
    let P = g.list ? await pull() : null, fresh = false;
    if (!P) { const all = (await api('GET', '/users/@me/lists?maxResults=100'))?.items || [], l = all.find(x => x.title === G_LIST) || await api('POST', '/users/@me/lists', { title: G_LIST }); g.list = l.id; fresh = true; P = await pull(); if (!P) throw new Error('google list'); }
    const { w, at } = await wkRead(env); if (fresh) w.tasks.forEach(x => { if (x.gid && !P.L.some(q => q.id === x.gid)) { delete x.gid; delete x.b; } });      // the list was deleted at Google: make it again rather than lose the tasks
    const by = new Map(P.L.map(q => [q.id, q])), S = w.start, snap = new Map(w.tasks.map(x => [x.id, { t: x.t, d: x.d, s: x.s }])), fix = new Map(), add = [], done = [], used = new Set([...w.tasks.map(x => x.gid), ...(w.out || []).map(q => q.gid)].filter(Boolean));
    const see = q => ({ t: wkTxt(q.title, 60), day: q.due ? q.due.slice(0, 10) : '', done: q.status === 'completed' }), dayNo = iso => S && iso ? Math.round((Date.parse(iso) - Date.parse(S)) / 864e5) : null, room = () => calls < 32;
    const td = (() => { const p = istParts(), n = dayNo(`${p.y}-${p2(p.mo)}-${p2(p.d)}`); return n == null ? 0 : Math.min(6, Math.max(0, n)); })();
    // 1. what left the week here
    for (const o of w.out || []) { if (now - o.at < 20e3) { continue; } if (!room()) break; if (by.has(o.gid)) await (o.op === 'del' ? api('DELETE', '/lists/' + g.list + '/tasks/' + o.gid) : api('PATCH', '/lists/' + g.list + '/tasks/' + o.gid, { status: 'completed' })); done.push(o.id); }
    // 2. tasks in the week that belong in Google
    for (const x of w.tasks) { if (x.k === false || !S) continue; const me = { t: x.t, day: gDay(S, x.d), done: x.s === 2 };
      if (!x.gid) { const twin = P.L.find(q => !used.has(q.id) && see(q).t === me.t && see(q).day === me.day); if (!twin && !room()) break;      // the same task is already there (an earlier try was cut off): link it, don't make a second one
        const q = twin || await api('POST', '/lists/' + g.list + '/tasks', { title: x.t, due: me.day + 'T00:00:00.000Z', status: me.done ? 'completed' : 'needsAction' }); if (!q) continue; if (!twin) news.push(q.id); used.add(q.id); fix.set(x.id, { gid: q.id, b: twin ? see(q) : me }); continue; }
      const q = by.get(x.gid); if (!q) { if (P.all) fix.set(x.id, { gone: true }); continue; }
      const it = see(q), b = x.b || it, send = {}, set = {}, nb = { ...it };      // each part on its own: whoever changed it wins; if both did, this side does
      if (me.t !== b.t) { if (me.t !== it.t) send.title = me.t; nb.t = me.t; } else if (it.t && it.t !== b.t) set.t = it.t;
      if (me.day !== b.day) { if (me.day !== it.day) send.due = me.day + 'T00:00:00.000Z'; nb.day = me.day; } else if (it.day !== b.day) { const n = dayNo(it.day); if (n != null && n >= 0 && n <= 6) set.d = n; else if (n != null && n > 6) { fix.set(x.id, { gone: true }); continue; } }      // moved past this week at Google: it leaves this week
      if (me.done !== b.done) { if (me.done !== it.done) send.status = me.done ? 'completed' : 'needsAction'; nb.done = me.done; } else if (it.done !== b.done) set.s = it.done ? 2 : 0;
      if (Object.keys(send).length) { if (!room()) continue; if (!await api('PATCH', '/lists/' + g.list + '/tasks/' + x.gid, send)) continue; if (send.due) moved = true; }
      if (Object.keys(set).length || JSON.stringify(nb) !== JSON.stringify(x.b)) fix.set(x.id, { ...set, b: nb }); }
    // 3. open tasks added at Google
    for (const q of P.L) { const it = see(q); if (used.has(q.id) || it.done || !it.t || q.deleted) continue; const n = dayNo(it.day); if (S && n != null && n > 6) continue; add.push({ id: rnd(5), g: '', t: it.t, d: n == null ? td : Math.max(0, n), s: 0, k: true, gid: q.id, b: it }); }
    // 4. write it all into the week as it is now
    if (fix.size || add.length || done.length) for (let n = 0; n < 6; n++) { const f = await wkRead(env), W = f.w; if (!W.start) { const p = istParts(), t = Date.UTC(p.y, p.mo - 1, p.d); W.start = new Date(t - ((new Date(t).getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10); }
      for (const [id, c] of fix) { const x = W.tasks.find(q => q.id === id), o = snap.get(id); if (!x) { if (c.gid) wkOut(W, 'del', { id, gid: c.gid, b: c.b }); continue; } if (c.gone) { if (x.t === o.t && x.d === o.d && x.s === o.s) W.tasks = W.tasks.filter(q => q !== x); else { delete x.gid; delete x.b; } continue; }
        if (c.gid) { x.gid = c.gid; if (x.k === undefined) x.k = true; } if (c.b) x.b = c.b; for (const k of ['t', 'd', 's']) if (c[k] !== undefined && x[k] === o[k]) x[k] = c[k]; }
      for (const x of add) if (W.tasks.length < 40 && !W.tasks.some(q => q.gid === x.gid)) W.tasks.push(x);
      W.out = (W.out || []).filter(q => !done.includes(q.id)); const t = await wkWrite(env, W, f.at); if (t) { again = f.at !== at; break; } }
    // 5. day order. A nicety: if Google refuses, the sync itself still counts; and the same order is never tried twice, so it can't go round in circles
    try { const L = (news.length || moved) && room() ? (await pull())?.L || [] : P.L, M = gMoves(L, news); if (M.moves.length && M.sig !== g.ord) { let all = true; for (const [id, prev] of M.moves) { if (!room()) { all = false; break; } await api('POST', '/lists/' + g.list + '/tasks/' + id + '/move' + (prev ? '?previous=' + encodeURIComponent(prev) : '')); } if (all) g.ord = M.sig; } } catch (e) {}
    g.err = g.why = ''; g.at = Date.now();
  } catch (e) { note = e.message || 'failed'; g.err = note === 'signin' ? 'signin' : e.api ? 'api' : 'wait'; g.why = e.why || (/^google/.test(note) ? note.slice(7) : 'no answer'); }
  const cur = await gGet(env); if (cur && cur.rt === g.rt) await dbPut(env, 'g', g);      // unless it was disconnected meanwhile
  await env.DB.prepare("UPDATE kv SET at = 0 WHERE k = 'g_lock'").bind().run();
  return again && note === 'ok' ? gSync(env) : note;
}
// vision board (30 Dec 2026): up to 6 photos with a few words. Private: only devices unlocked with the PIN, never the automatic checks.
// 'vb' = { items: [{ id, k, t, l }], gone }; each photo sits in its own row 'vbp:<id>' as plain text (a JPEG data link), so nothing big is parsed here.
// A photo taken off the board is kept 15 minutes for Undo, then deleted for good (on the next save or feed request).
const VB_MAX = 6, VB_KEEP = 15 * 60e3, VB_ID = /^[a-f0-9]{12}$/;
async function vbGet(env) { return (await dbGet(env, ['vb'])).vb || { v: { items: [] }, at: 0 }; }
async function vbClean(env, items) {
  const q = items.filter(x => x.id).map(x => 'vbp:' + x.id);
  await env.DB.prepare("DELETE FROM kv WHERE k LIKE 'vbp:%' AND at < ?" + (q.length ? ` AND k NOT IN (${q.map(() => '?').join(',')})` : '')).bind(Date.now() - VB_KEEP, ...q).run();
}
async function visionPhoto(env, text) {
  if (text.length < 100 || text.length > 1500000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]/.test(text.slice(0, 40))) return [400, { error: 'That photo couldn’t be read. Try another one.' }];
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM kv WHERE k LIKE 'vbp:%'").first();
  if (n && n.n >= 24) return [429, { error: 'Too many photos at once. Try again in 15 minutes.' }];
  const id = rnd(6);
  await env.DB.prepare('INSERT INTO kv (k, v, at) VALUES (?, ?, ?)').bind('vbp:' + id, text, Date.now()).run();
  return [200, { id }];
}
async function visionSave(env, body) {
  if (!Array.isArray(body.items)) return [400, { error: 'Nothing to save.' }];
  const was = (await vbGet(env)).v.items || [], { results } = await env.DB.prepare("SELECT k FROM kv WHERE k LIKE 'vbp:%'").all(), have = new Set(results.map(x => x.k.slice(4)));
  const items = body.items.map(x => ({ id: VB_ID.test(x && x.id) && have.has(x.id) ? x.id : '', k: Number.isInteger(x && x.k) && x.k >= 0 && x.k < 8 ? x.k : null, t: String((x && x.t) || '').trim().slice(0, 24), l: String((x && x.l) || '').trim().slice(0, 28) }))
    .filter(x => x.id || x.k != null).slice(0, VB_MAX);
  const off = was.filter(x => x.id && !items.some(y => y.id === x.id));
  for (const x of off) await env.DB.prepare('UPDATE kv SET at = ? WHERE k = ?').bind(Date.now(), 'vbp:' + x.id).run();      // its 15 minutes start now
  await dbPut(env, 'vb', { items, gone: Date.now() });
  await vbClean(env, items);
  const v = await vbGet(env); return [200, { items: v.v.items, at: v.at }];
}
// find a stock by its ticker: NSE (then BSE) for India, US exchanges for the US
async function lookup(q, mkt) {
  q = String(q || '').trim().toUpperCase().replace(/^(NSE|BSE|NASDAQ|NYSE):/, '');
  if (!/^[A-Z0-9&._\-]{1,20}$/.test(q)) return null;
  const tries = mkt === 'us' ? [[q.replace(/\./g, '-'), null]] : [[q + '.NS', 'NSE'], [q + '.BO', 'BOM']];
  for (const [ys, ex] of tries) {
    try {
      const m = (await get('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(ys) + '?range=1d&interval=1d', { json: true })).chart.result[0].meta;
      if (!m || m.regularMarketPrice == null) continue;
      const e = ex || ({ NMS: 'NASDAQ', NGM: 'NASDAQ', NCM: 'NASDAQ', NYQ: 'NYSE', PCX: 'NYSEARCA', ASE: 'NYSEAMERICAN', BTS: 'BATS' }[m.exchangeName] || 'NYSE');
      return { sym: e + ':' + q, name: String(m.longName || m.shortName || q).replace(/\s+(Limited|Ltd\.?|Inc\.?|Corporation|Corp\.?)$/i, ''), tick: q, price: m.regularMarketPrice, currency: m.currency };
    } catch (e) {}
  }
  return null;
}

/* ---------------- v2: one clean feed for the app ---------------- */
const IST_DMY = s => { const m = String(s || '').match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2})/); return m ? Date.parse(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:00+05:30`) : null; };
const rateOf = v => { const m = String(v || '').match(/([\d,]+(?:\.\d+)?)\s*(?:\(\s*([+\-−]?[\d,]+(?:\.\d+)?)\s*\))?/); if (!m) return null;
  const p = parseFloat(m[1].replace(/,/g, '')), c = m[2] != null ? parseFloat(m[2].replace(/,/g, '').replace('−', '-')) : null; return p > 0 ? { p, c } : null; };
const isoDay = s => { const t = Date.parse(s); return t ? new Date(t + 6 * 3600e3).toISOString().slice(0, 10) : null; };
async function feed(env) {
  const cfg = await getCfg(env);
  const keys = ['vb', 'wk', 'sheet1', 'idx', 'env', 'log', 'metal_hist', 'ibja', 'gr_silver', 'gr_gold', 'news_India', 'news_World', 'news_Markets', 'news_USMarkets', 'news_Local', 'news_Watch', 'news_WatchUS', 'news_BySym', 'news_BySymUS', 'news_Bullion', 'mood', 'tech', 'outlook', 'gold_read'];
  const d = await dbGet(env, keys), VB = d.vb, WK = d.wk; delete d.vb; delete d.wk;
  if (VB?.v?.gone && Date.now() - VB.v.gone > VB_KEEP) { try { await vbClean(env, VB.v.items); await env.DB.prepare('UPDATE kv SET v = ? WHERE k = ? AND at = ?').bind(JSON.stringify({ items: VB.v.items }), 'vb', VB.at).run(); } catch (e) {} }
  const E = d.env?.v || {}, rows = (d.sheet1?.v || []).slice(1);
  const quotes = {};
  rows.forEach(r => {
    const sym = String(r[0] || '').trim(), p = num(r[1]), c = num(r[2]);
    if (!sym || p == null) return;
    quotes[sym] = { p, c, pct: c != null && p !== c ? c / (p - c) * 100 : num(r[3]), prev: c != null ? p - c : null,
      hi52: num(r[4]), lo52: num(r[5]), src: r[23] === 'yahoo' ? 'yahoo' : 'google', at: num(r[24]) ? num(r[24]) * 1000 : null };
  });
  // gold (24K, per gram) and silver (per kg) from the GoodReturns tables: newest first
  const metals = { gold: [], silver: [] };
  rows.forEach(r => {
    const g = rateOf(r[9]), gd = isoDay(r[8]), s = rateOf(r[15]), sd = isoDay(r[12]);
    if (g && gd) metals.gold.push({ date: gd, p: g.p, c: g.c });
    if (s && sd) metals.silver.push({ date: sd, p: s.p, c: s.c });
  });
  metals.source = 'GoodReturns Bangalore';
  const I = d.ibja?.v;
  if (I && I.gold?.length && I.silver?.length) {           // IBJA (official, before GST), with ~4 months of history: newest first
    const withChg = list => list.map((x, i) => ({ date: x.date, p: x.p, c: i ? +(x.p - list[i - 1].p).toFixed(2) : null })).reverse();
    metals.gold = withChg(I.gold); metals.silver = withChg(I.silver); metals.source = 'IBJA'; metals.at = d.ibja.at;
    metals.goldSource = 'IBJA'; metals.silverSource = 'IBJA';
  }
  const GG = d.gr_gold?.v;                                 // gold: GoodReturns Bangalore 24K per gram, as many days as kept
  if (GG) {
    const list = Object.keys(GG).filter(k => /^\d{4}-/.test(k)).sort().map(k => ({ date: k, p: GG[k] }));
    if (list.length >= 2) { metals.gold = list.map((x, i) => ({ date: x.date, p: x.p, c: i ? x.p - list[i - 1].p : null })).reverse(); metals.goldSource = 'GoodReturns Bangalore'; }
  }
  const GS = d.gr_silver?.v;                               // silver: GoodReturns Bangalore (jewellers' rate), as many days as kept
  if (GS && Object.keys(GS).length >= 2) {
    const list = Object.keys(GS).sort().map(k => ({ date: k, p: GS[k] }));
    metals.silver = list.map((x, i) => ({ date: x.date, p: x.p, c: i ? x.p - list[i - 1].p : null })).reverse();
    metals.silverSource = 'GoodReturns Bangalore';
  }
  if (metals.goldSource === 'GoodReturns Bangalore' && metals.silverSource === 'GoodReturns Bangalore') { metals.source = 'GoodReturns Bangalore'; metals.at = Math.max(d.gr_gold?.at || 0, d.gr_silver?.at || 0) || metals.at; }
  // ~3 months of daily rates for the dip view (30-day average, 3-month range): GoodReturns where we have it, older days from IBJA
  // scaled to GoodReturns' level (IBJA is before GST and jewellers' margin; the median ratio on days both have bridges the two)
  try {
    const cut = new Date(Date.now() - 100 * 864e5).toISOString().slice(0, 10), long = {};
    for (const m of ['gold', 'silver']) {
      const gr = {}; metals[m].forEach(x => { if (x.date >= cut) gr[x.date] = x.p; });
      const ib = {}; ((I && I[m]) || []).forEach(x => { if (x.date >= cut) ib[x.date] = x.p; });
      const both = Object.keys(gr).filter(k => ib[k]), rs = both.map(k => gr[k] / ib[k]).sort((a, b) => a - b);
      const ratio = metals[m + 'Source'] === 'IBJA' ? 1 : rs.length >= 3 ? rs[rs.length >> 1] : null;
      const days = new Set([...Object.keys(gr), ...(ratio ? Object.keys(ib) : [])]);
      long[m] = [...days].sort().map(k => [k, gr[k] != null ? gr[k] : Math.round(ib[k] * ratio * 100) / 100]);
    }
    metals.long = long;
  } catch (e) {}
  const charts = {};
  (d.idx?.v || []).slice(1).forEach(r => {
    charts[r[0]] = { p: num(r[1]), prev: num(r[2]), at: num(r[3]) ? num(r[3]) * 1000 : null, hi: num(r[5]), lo: num(r[6]),
      line: String(r[4] || '').split(';').map(x => x.split(':').map(Number)).filter(x => x.length === 2 && isFinite(x[0]) && isFinite(x[1])).map(([t, v]) => [t * 1000, v]) };
  });
  const news = {};
  { const L = d.news_Local, W = d.news_Watch;
    news.Local = { at: L?.at || null, city: L?.v?.city || '', items: (L?.v?.items || []).map(i => ({ t: i.text, u: i.link, at: i.at })) };
    news.Watch = { at: W?.at || null, items: (W?.v || []).map(i => ({ t: i.text, u: i.link, sym: i.sym, tick: i.tick, kind: i.kind, label: i.label, at: i.at })) };
    news.Mood = { at: d.mood?.at || null, ...(d.mood?.v || {}) };
    news.Bullion = { at: d.news_Bullion?.at || null, sum: d.news_Bullion?.v?.sum || null };
    news.BySym = { ...(d.news_BySym?.v || {}), ...(d.news_BySymUS?.v || {}) };
    Object.values(news.BySym).forEach(a => a.forEach(x => delete x.k));
    const WU = d.news_WatchUS; news.WatchUS = { at: WU?.at || null, items: (WU?.v || []).map(i => ({ t: i.text, u: i.link, sym: i.sym, tick: i.tick, kind: i.kind, label: i.label, at: i.at })) }; }
  ['India', 'World', 'Markets', 'USMarkets'].forEach(s => { const x = d['news_' + s]; news[s] = { at: x?.at || null, items: (x?.v || []).map(i => ({ t: i.text, u: i.link, at: i.at })) }; });
  const a = E.aqi;
  const ages = Object.fromEntries(Object.entries(d).filter(([k]) => !['log', 'metal_hist', 'ibja', 'gr_silver', 'gr_gold', 'gold_read'].includes(k)).map(([k, x]) => [k, Math.round((Date.now() - x.at) / 1000)]));
  return {
    v: 2, at: Date.now(),
    quotes, charts, metals, news,
    aqi: a ? { aqi: num(a[0]), name: a[1], at: IST_DMY(a[2]), main: a[3], us: num(a[4]) } : null,
    metar: E.metar || [],
    airports: (E.airports || []).map(x => ({ code: x[0], lat: num(x[1]), lon: num(x[2]), name: x[3], raw: x[4] })),
    settings: cfg.settings, watchlist: cfg.watch, places: cfg.places || [], settingsAt: cfg.at,
    vision: { at: VB?.at || 0 },                          // only when the board last changed; words and photos come from /v2/vision
    week: { at: WK?.at || 0 },                            // the same for 'My week' (/v2/week)
    tech: d.tech?.v || {},
    outlook: d.outlook?.v || null,
    mkt: { events: mktEvents() },
    gold: { events: GOLD_EVENTS.map(e => e.slice(0, 4)), read: d.gold_read?.v?.cur || null, track: d.gold_read?.v?.track || [] },
    health: { ages, runs: d.log?.v || {}, pricesAt: d.sheet1?.at || null },
  };
}

// Only the app's own pages may call the server from a browser (the test copies run on localhost); everything else is refused.
const ORIGINS = /^(https:\/\/2mintrails\.github\.io|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const corsFor = req => { const o = req.headers.get('Origin') || '';
  return { ...(ORIGINS.test(o) ? { 'Access-Control-Allow-Origin': o, Vary: 'Origin' } : {}), 'Access-Control-Allow-Headers': 'Content-Type, X-Desk-Key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }; };
export default {
  // two crons: every minute = the regular jobs; every 5 minutes = the news judge alone (its own allowance of outside calls)
  async scheduled(event, env, ctx) { ctx.waitUntil(event.cron === '*/5 * * * *' ? runJob(env, 'judge').then(() => runJob(env, 'goldread')) : event.cron === '1-59/2 * * * *' ? gSync(env).catch(() => {}) : tick(env, event.scheduledTime)); },
  async fetch(req, env, ctx) {
    const u = new URL(req.url), CORS = corsFor(req);
    const out = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: CORS });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      const body = async () => { try { return await req.json(); } catch (e) { return {}; } };
      if (u.pathname === '/v2/unlock' && req.method === 'POST') { const [code, o] = await unlock(env, await body()); return out(o, code); }
      if (u.pathname === '/' ) return new Response('Desk Ticker server.', { headers: { 'Content-Type': 'text/plain' } });
      if (u.pathname === '/v2/google/back') return gReturn(env, u, ctx);      // Google sends the person here; the one-time state is the check
      const me = await whoIs(env, req);                      // everything below needs a trusted device (or the automatic check)
      if (!me) return out({ error: 'locked' }, 401);
      if (u.pathname === '/v2/settings' && req.method === 'POST') { const [code, o] = await saveSettings(env, await body()); return out(o, code); }
      if (u.pathname === '/v2/devices') { const [code, o] = await devicesApi(env, me, req.method === 'POST' ? await body() : {}); return out(o, code); }
      if (u.pathname === '/v2/vision' || u.pathname === '/v2/vision/photo') {
        if (me.id === 'ci') return out({ error: 'private' }, 403);
        if (u.pathname === '/v2/vision') { if (req.method === 'POST') { const [code, o] = await visionSave(env, await body()); return out(o, code); } const v = await vbGet(env); return out({ items: v.v.items || [], at: v.at }); }
        if (req.method === 'POST') { if (+req.headers.get('Content-Length') > 1600000) return out({ error: 'That photo is too big.' }, 413); const [code, o] = await visionPhoto(env, await req.text()); return out(o, code); }
        const id = u.searchParams.get('id') || '', row = VB_ID.test(id) ? await env.DB.prepare('SELECT v FROM kv WHERE k = ?').bind('vbp:' + id).first() : null;
        return row ? new Response(row.v, { headers: { ...CORS, 'Content-Type': 'text/plain; charset=utf-8' } }) : out({ error: 'not found' }, 404);
      }
      if (u.pathname === '/v2/week') {
        if (me.id === 'ci') return out({ error: 'private' }, 403);
        const [code, o] = await weekApi(env, req.method === 'POST' ? await body() : null, ctx); return out(o, code);
      }
      if (u.pathname.startsWith('/v2/google')) {
        if (me.id === 'ci') return out({ error: 'private' }, 403);
        if (u.pathname === '/v2/google') return out(await gState(env));
        if (req.method === 'POST' && u.pathname === '/v2/google/start') { const [code, o] = await gStart(env, u); return out(o, code); }
        if (req.method === 'POST' && u.pathname === '/v2/google/sync') { const g = await gGet(env); if (g && Date.now() - (g.at || 0) > 15e3) await gSync(env); return out(await gState(env)); }
        if (req.method === 'POST' && u.pathname === '/v2/google/off') { await gOff(env, (await body()).keep !== false); return out(await gState(env)); }
        return out({ error: 'not found' }, 404);
      }
      if (u.pathname === '/v2/hist') return out(await hist(env, String(u.searchParams.get('sym') || '').slice(0, 40), u.searchParams.get('r')));
      if (u.pathname === '/v2/lookup') return out(await lookup(u.searchParams.get('q'), u.searchParams.get('mkt')));
      if (u.pathname === '/v2/local') return out(await localHere(env, +u.searchParams.get('lat'), +u.searchParams.get('lon'), u.searchParams.get('city')));
      if (u.pathname === '/v2/sky') return out(await imdSky(u.searchParams.get('st')));
      if (u.pathname === '/v2/feed') return out(await feed(env));
      if (u.pathname === '/v1/status') {
        const d = await dbGet(env, ['log', 'sheet1', 'idx', 'env', 'news_India', 'news_World', 'news_Markets', 'news_USMarkets', 'sheet_diag']);
        const ages = Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'log' && k !== 'sheet_diag').map(([k, x]) => [k, Math.round((Date.now() - x.at) / 60e3) + ' min ago']));
        return out({ now: istStamp(), ages, runs: d.log?.v || {}, sheet: d.sheet_diag ? { ...d.sheet_diag.v, at: istStamp(d.sheet_diag.at) } : null });
      }
      if (u.pathname === '/v1/model' && me.id === 'ci' && req.method === 'POST') {   // the outlook numbers from the weekly GitHub fit (market prices only)
        const m = await body(); if (!m?.A?.w || !m?.B?.w) return out({ error: 'bad model' }, 400);
        await dbPut(env, 'outlook_model', m); return out({ ok: true, days: m.B.days, r2: m.B.r2 });
      }
      if (u.pathname === '/v1/judge' && me.id === 'ci' && req.method === 'POST') {   // relevance test from GitHub (public headlines only, at most 60)
        const b = await body(); const items = (Array.isArray(b?.items) ? b.items : []).slice(0, 60).map(x => ({ t: String(x.t || '').slice(0, 300), d: String(x.d || '').slice(0, 300), co: (x.co || []).slice(0, 6).map(String) }));
        const dbg = []; const verdicts = await judgeHeadlines(env, items, dbg); return out({ verdicts, raw: dbg });
      }
      if (u.pathname === '/v1/pin' && me.id === 'ci') return out(u.searchParams.get('reset') === 'yes' ? await resetPin(env) : pinState(await getCfg(env)));
      if (u.pathname === '/v1/run' && me.id === 'ci') {        // run one job now (only the deploy step uses this); at most once a minute per job
        const job = u.searchParams.get('job') || 'prices';
        if (!/^(prices|env|metals|tech|outlook|news:(India|World|Markets|USMarkets|Local|Watch|WatchUS|Bullion|Mood))$/.test(job)) return out({ error: 'unknown job' }, 400);
        const last = (await dbGet(env, ['log'])).log?.v?.[job];
        if (last && last.at === istStamp().slice(0, 16) + last.at.slice(16)) return out({ job, note: 'ran this minute already', last });
        return out({ job, note: await runJob(env, job) });
      }
      return out({ error: 'not found' }, 404);
    } catch (e) { return out({ error: 'server error' }, 500); }
  },
};
