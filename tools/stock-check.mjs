// Per-stock data check (17 Dec 2026): for every stock in the portfolio list (read from the server, never printed), does the server have
// its quote, 1-year range, tag data (tech), fundamentals, analysts, news, and does the pop-up history work? Prints COUNTS and, for each
// stock with gaps, only its position in the list (#1, #2…) and what is missing — never a name or symbol (this repo's logs are public).
const URL = 'https://desk-ticker.twominutetrails.workers.dev', K = process.env.K, H = { 'X-Desk-Key': K };
const j = async p => (await fetch(URL + p, { headers: H })).json();
const cfg = await j('/v2/settings'), w = (cfg.watch || cfg.settings?.watch || {}), list = [...(w.in || []), ...(w.large || []), ...(w.us || [])].filter(x => !/^INDEX/.test(x.sym));
const f = await j('/v2/feed'), quotes = f.quotes || {}, tech = f.tech || {}, by = (f.news || {}).BySym || {};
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
