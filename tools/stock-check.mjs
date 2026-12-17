// Per-stock data check (17 Dec 2026): for every stock in the portfolio list (read from the server, never printed), does the server have
// its quote, 1-year range, tag data (tech), fundamentals, analysts, news, and does the pop-up history work? Prints COUNTS and, for each
// stock with gaps, only its position in the list (#1, #2…) and what is missing — never a name or symbol (this repo's logs are public).
const URL = 'https://desk-ticker.twominutetrails.workers.dev', K = process.env.K, H = { 'X-Desk-Key': K };
const j = async p => (await fetch(URL + p, { headers: H })).json();
const f = await j('/v2/feed'), w = f.watchlist || {}, list = [...(w.in || []), ...(w.large || []), ...(w.us || [])].filter(x => !/^INDEX/.test(x.sym));
const quotes = f.quotes || {}, tech = f.tech || {}, by = (f.news || {}).BySym || {};
const tk = s => String(s).replace(/^[A-Z]+:/, '');
const keyLike = (obj, sym) => obj[sym] ?? obj[tk(sym)] ?? Object.entries(obj).find(([k]) => k.endsWith(':' + tk(sym)) || k === tk(sym))?.[1];
let n = 0; const tot = {}; const bad = [];
for (const [i, x] of list.entries()) {
  const q = keyLike(quotes, x.sym) || {}, t = keyLike(tech, x.sym) || {}, nw = keyLike(by, x.sym) || [];
  let h = {}; try { h = await j('/v2/hist?sym=' + encodeURIComponent(x.sym) + '&r=1y'); } catch (e) { h = { error: 'fetch' }; }
  const has = { quote: q.p != null, sheetRange: !!(q.hi52 && q.lo52), tech: !!t.sma50, techRange: !!(t.hi52 && t.lo52), fundamentals: !!(t.f && t.f.pe !== undefined), analysts: !!(t.f && t.f.an), sector: !!(t.f && t.f.sec), news7d: nw.length > 0, popupHist: !!(h.pts && h.pts.length), popupRange: !!(h.hi52 && h.lo52) };
  Object.entries(has).forEach(([k, v]) => tot[k] = (tot[k] || 0) + (v ? 1 : 0)); n++;
  const miss = Object.entries(has).filter(([, v]) => !v).map(([k]) => k);
  if (miss.length) bad.push(`#${i + 1} (${x.sym.split(':')[0]}${t.at ? ', tech age ' + Math.round((Date.now() - t.at) / 36e5) + 'h' : ', no tech'}${h.error ? ', hist error: ' + String(h.error).slice(0, 60) : ''}) missing: ${miss.join(', ')}`);
}
console.log('stocks', n); Object.entries(tot).forEach(([k, v]) => console.log(' ', k.padEnd(13), v + '/' + n));
console.log('\nstocks with gaps (list position, exchange):'); bad.forEach(b => console.log(' ', b));
// the tech job's last note, with every ticker replaced by its list position (the note names stocks)
const st = await j('/v1/status'), run = (st.runs || {}).tech || {};
const tkey = s => String(s || '').toUpperCase().replace(/^(NSE|BSE|BOM|NASDAQ|NYSE|NYSEARCA):/, '').replace(/\.(NS|BO)$/, '').replace(/[^A-Z0-9&\-]/g, '').slice(0, 20);
let note = String(run.note || '');
list.forEach((x, i) => { const t = tkey(x.sym); if (t) note = note.split(new RegExp('\\b' + t.replace(/[&\-]/g, '\\$&') + '\\b', 'g')).join('#' + (i + 1)); });
note = note.replace(/\bmkt [A-Z0-9^.=]+/g, 'mkt index');
console.log('\ntech job last run', run.at ? new Date(run.at).toISOString() : '', run.ok === false ? 'FAILED' : '', '\n ', note.replace(/\b[A-Z][A-Z0-9&\-]{2,}\b(?= (ok|failed))/g, '#?'));
