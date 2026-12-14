// Data test (14 Dec 2026): can we get (1) results / dividend dates from Yahoo for Indian and US stocks, (2) NSE's ASM/GSM
// watch lists, (3) promoter pledge data, (4) NSE board-meeting (results) dates? Runs from GitHub's servers, which, like
// Cloudflare, are data-centre addresses. Uses a public sample (Nifty 50 / large US names), never the portfolio.
// Prints only status codes, sizes and counts: no stock names, no headlines.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const IN = ['RELIANCE', 'TCS', 'HDFCBANK', 'INFY', 'ICICIBANK', 'ITC', 'LT', 'SBIN', 'BHARTIARTL', 'HINDUNILVR', 'BEL', 'NTPC', 'TITAN', 'MARUTI', 'SUNPHARMA', 'WIPRO', 'ONGC', 'COALINDIA', 'TATASTEEL', 'ASIANPAINT'].map(s => s + '.NS');
const US = ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL'];
const t0 = Date.now(), day = 86400e3, out = [];
const log = (k, v) => { out.push(k + ': ' + v); console.log(k + ': ' + v); };

// 1 · Yahoo calendarEvents (same cookie + crumb route the server already uses)
async function yahoo() {
  const r1 = await fetch('https://fc.yahoo.com/', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const cookie = (r1.headers.get('set-cookie') || '').split(/,(?=\s*\w+=)/).map(x => x.split(';')[0].trim()).filter(Boolean).join('; ');
  const crumb = (await (await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } })).text()).trim();
  log('Yahoo session', `cookie ${r1.status} (${cookie ? cookie.split(';').length : 0}) · crumb ${crumb && crumb.length <= 40 ? 'ok' : 'missing'}`);
  if (!crumb || crumb.length > 40) return;
  for (const [name, list] of [['Yahoo India (20)', IN], ['Yahoo US (5)', US]]) {
    const codes = {}; let ok = 0, earn = 0, earnAhead = 0, earnEst = 0, exdiv = 0, exdivAhead = 0, divDate = 0; const lead = [];
    for (const s of list) {
      try {
        const r = await fetch('https://query2.finance.yahoo.com/v10/finance/quoteSummary/' + s + '?modules=calendarEvents&crumb=' + encodeURIComponent(crumb), { headers: { 'User-Agent': UA, Cookie: cookie } });
        codes[r.status] = (codes[r.status] || 0) + 1; const c = ((await r.json()).quoteSummary?.result?.[0] || {}).calendarEvents || {}; ok++;
        const e = (c.earnings?.earningsDate || []).map(x => x.raw * 1000);
        if (e.length) { earn++; if (Math.max(...e) > t0) { earnAhead++; lead.push(Math.round((Math.min(...e.filter(x => x > t0)) - t0) / day)); } }
        if (c.earnings?.isEarningsDateEstimate) earnEst++;
        if (c.exDividendDate?.raw) { exdiv++; if (c.exDividendDate.raw * 1000 > t0) exdivAhead++; }
        if (c.dividendDate?.raw) divDate++;
      } catch (e) { codes[e.name] = (codes[e.name] || 0) + 1; }
    }
    lead.sort((a, b) => a - b);
    log(name, `answered ${ok} · results date ${earn} (upcoming ${earnAhead}, marked estimate ${earnEst}; days ahead min ${lead[0] ?? '-'} / max ${lead.at(-1) ?? '-'}) · ex-dividend date ${exdiv} (upcoming ${exdivAhead}) · pay date ${divDate} · replies ${JSON.stringify(codes)}`);
  }
}

// 2–4 · NSE (website session cookie first, then its JSON API) and NSE archive files
const D = n => { const d = new Date(Date.now() + n * 86400e3); return String(d.getUTCDate()).padStart(2, '0') + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + d.getUTCFullYear(); };
async function nse() {
  const h = { 'User-Agent': UA, Accept: 'text/html,application/json', 'Accept-Language': 'en-US,en;q=0.9' };
  let cookie = '';
  try {
    const r = await fetch('https://www.nseindia.com/', { headers: h, signal: AbortSignal.timeout(15000) });
    cookie = (r.headers.getSetCookie?.() || []).map(x => x.split(';')[0]).join('; ');
    log('NSE home', `${r.status} · cookies ${cookie ? cookie.split(';').length : 0}`);
  } catch (e) { log('NSE home', 'failed (' + e.name + ')'); }
  const api = [['ASM list', 'reportASM'], ['GSM list', 'reportGSM'], ['Promoter pledge', 'corporate-pledgedata?index=equities'], ['Board meetings', 'corporate-board-meetings?index=equities'], ['Board meetings, next 90 days', 'corporate-board-meetings?index=equities&from_date=' + D(0) + '&to_date=' + D(90)], ['Corporate actions, next 90 days', 'corporates-corporateActions?index=equities&from_date=' + D(0) + '&to_date=' + D(90)]];
  for (const [name, path] of api) {
    try {
      const r = await fetch('https://www.nseindia.com/api/' + path, { headers: { ...h, Accept: 'application/json', Referer: 'https://www.nseindia.com/', Cookie: cookie }, signal: AbortSignal.timeout(15000) });
      const txt = await r.text(); let n = '-';
      try { const j = JSON.parse(txt); n = Array.isArray(j) ? j.length : Array.isArray(j.data) ? j.data.length : j.longterm || j.shortterm ? `long ${j.longterm?.data?.length ?? '-'} / short ${j.shortterm?.data?.length ?? '-'}` : Object.keys(j).length + ' keys'; } catch { n = 'not JSON'; }
      log('NSE ' + name, `${r.status} · ${txt.length} bytes · items ${n}`);
    } catch (e) { log('NSE ' + name, 'failed (' + e.name + ')'); }
  }
  for (const [name, u] of [['NSE archive (equity list)', 'https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv']]) {
    try { const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) }); const txt = await r.text(); log(name, `${r.status} · ${txt.split('\n').length} lines`); }
    catch (e) { log(name, 'failed (' + e.name + ')'); }
  }
}

// 5 · BSE website reachability (its data API needs exact paths; this only says whether BSE answers us at all)
async function bse() {
  for (const [name, u] of [['BSE home', 'https://www.bseindia.com/'], ['BSE API', 'https://api.bseindia.com/BseIndiaAPI/api/DefaultData/w?Fdate=&Purposecode=P5&strSearch=S&ddlcategorys=E&ddlindustrys=&scripcode=&segment=0&TDate=']]) {
    try { const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: 'https://www.bseindia.com/' }, signal: AbortSignal.timeout(15000) }); const txt = await r.text(); log(name, `${r.status} · ${txt.length} bytes`); }
    catch (e) { log(name, 'failed (' + e.name + ')'); }
  }
}

await yahoo(); await nse(); await bse();
console.log('\ntook ' + Math.round((Date.now() - t0) / 1000) + ' s');
