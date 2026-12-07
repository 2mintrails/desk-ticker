// Fits the S&P 500 "likely opening zone" from free Yahoo data (market prices only, nothing personal).
// How the S&P 500 opened (open vs previous close) is compared with what moved since the US close:
//   es  S&P 500 futures (ES=F), change since the previous 4 PM New York close
//   eu  Euro Stoxx 50 today so far        nk  Nikkei 225 today (closed by then)
// Read at two times (New York): 4:00 AM (Europe just open, when the slide starts showing a call) and 9:00 AM (last call before the open).
// Adds model U to outlook-model.json (written first by outlook-fit.mjs). Node 20+.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const UA = { 'User-Agent': 'Mozilla/5.0 (DeskTicker outlook fit)' };
async function chart(sym, range, interval) {
  const u = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(u, { headers: UA });
    if (r.ok) { const j = await r.json(), x = j.chart.result[0], q = x.indicators.quote[0];
      return x.timestamp.map((t, k) => ({ t: t * 1000, o: q.open[k], c: q.close[k] })).filter(b => b.c != null && b.o != null); }
    await new Promise(s => setTimeout(s, 1500));
  }
  throw new Error(sym + ' ' + interval + ' failed');
}
const H = 3600e3;
const nyDay = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const nyOff = t => Date.parse(new Date(t).toLocaleString('en-US', { timeZone: 'America/New_York' })) - Date.parse(new Date(t).toLocaleString('en-US', { timeZone: 'UTC' }));
const ny = (day, hh, mm = 0) => { const g = Date.parse(day + 'T00:00:00Z') + hh * H + mm * 60e3; return g - nyOff(g + 5 * H); };   // New York wall time → UTC ms
const at = (bars, t) => { let lo = 0, hi = bars.length - 1, best = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m].t < t) { best = bars[m]; lo = m + 1; } else hi = m - 1; } return best && t - best.t < 4 * 86400e3 ? best.c : null; };
const today = (bars, t) => { const d0 = Date.parse(new Date(t).toISOString().slice(0, 10) + 'T00:00:00Z'), prev = at(bars, d0), now = at(bars, t);
  return bars.some(b => b.t >= d0 && b.t < t) && prev && now ? now / prev - 1 : 0; };
const spx = await chart('^GSPC', '2y', '1d'), spy = await chart('SPY', '2y', '1d');
const H1 = {}; for (const s of ['ES=F', '^STOXX50E', '^N225']) H1[s] = await chart(s, '2y', '1h');
console.log('bars:', 'GSPC', spx.length, 'SPY', spy.length, Object.entries(H1).map(([k, v]) => k + ' ' + v.length + ' from ' + new Date(v[0].t).toISOString().slice(0, 10)).join(', '));
const start = Math.max(...Object.values(H1).map(b => b[0].t)), spyBy = Object.fromEntries(spy.map((b, i) => [nyDay(b.t), { o: b.o, pc: i ? spy[i - 1].c : null }]));
const rows = [];
for (let i = 1; i < spx.length; i++) {
  const d = nyDay(spx[i].t), pd = nyDay(spx[i - 1].t), y = spx[i].o / spx[i - 1].c - 1, ref = ny(pd, 16);
  const sp = spyBy[d], ySpy = sp && sp.pc ? sp.o / sp.pc - 1 : null;
  if (ref < start || !isFinite(y) || Math.abs(y) > 0.06) continue;
  const since = (s, t) => { const a = at(H1[s], ref), b = at(H1[s], t); return a && b ? b / a - 1 : null; };
  const x = t => [since('ES=F', t), today(H1['^STOXX50E'], t), today(H1['^N225'], t)];
  const E = x(ny(d, 4)), L = x(ny(d, 9));
  if (E.some(v => v == null) || L.some(v => v == null)) continue;
  rows.push({ d, y, ySpy, E, L });
}
function fit(X, y, lam = 1e-6) {
  const n = X[0].length + 1, A = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  X.forEach((x, k) => { const v = [1, ...x]; for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) A[i][j] += v[i] * v[j]; A[i][n] += v[i] * y[k]; } });
  for (let i = 1; i < n; i++) A[i][i] += lam * X.length;
  for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < n; r++) if (r !== i) { const f = A[r][i] / A[i][i]; for (let c = i; c <= n; c++) A[r][c] -= f * A[i][c]; } }
  return A.map((r, i) => r[n] / r[i]);
}
const pred = (w, x) => w[0] + x.reduce((s, v, i) => s + v * w[i + 1], 0);
const K = 0.67, FLAT = 0.001, N = 120;
const yS = rows.map(r => r.y).sort((a, b) => Math.abs(a) - Math.abs(b));
console.log(`${rows.length} days (${rows[0]?.d} → ${rows.at(-1)?.d}); median |S&P index gap| ${(Math.abs(yS[yS.length >> 1]) * 100).toFixed(3)}%`);
for (const key of ['E', 'L']) {
  let dirN = 0, dirOk = 0, zone = 0, n = 0, maeM = 0, maeZ = 0, sdS = 0;
  for (let i = rows.length - N; i < rows.length; i++) {
    const tr = rows.slice(0, i), w = fit(tr.map(r => r[key]), tr.map(r => r.y));
    const res = tr.map(r => r.y - pred(w, r[key])), sd = Math.sqrt(res.reduce((s, e) => s + e * e, 0) / (res.length - 4));
    const p = pred(w, rows[i][key]), y = rows[i].y; n++; sdS += sd;
    maeM += Math.abs(y - p); maeZ += Math.abs(y); if (Math.abs(y) >= FLAT && Math.abs(p) >= FLAT) { dirN++; if (Math.sign(p) === Math.sign(y)) dirOk++; }
    if (Math.abs(y - p) <= K * sd) zone++;
  }
  const w = fit(rows.map(r => r[key]), rows.map(r => r.y));
  console.log(`walk-forward ${key === 'E' ? '4 AM NY' : '9 AM NY'}, last ${n} days: direction right ${dirOk}/${dirN}, inside zone ${zone}/${n} (zone ±${(K * sdS / n * 100).toFixed(2)}%), avg miss ${(maeM / n * 100).toFixed(3)}% vs ${(maeZ / n * 100).toFixed(3)}% for "no change"; weights ${['const', 'es', 'eu', 'nk'].map((f, i) => f + ' ' + w[i].toFixed(3)).join(', ')}`);
}
// the same with SPY's open as the target (a real traded price, not the index's first calculation)
const rs = rows.filter(r => r.ySpy != null), wS = fit(rs.map(r => r.L), rs.map(r => r.ySpy));
console.log('SPY target, 9 AM NY weights', ['const', 'es', 'eu', 'nk'].map((f, i) => f + ' ' + wS[i].toFixed(3)).join(', '));
// model U: 9 AM fit, used all morning; with its last-20 backtest for the track record
const LAST = 20, train = rows.slice(0, -LAST), test = rows.slice(-LAST), wT = fit(train.map(r => r.L), train.map(r => r.y));
const resT = train.map(r => r.y - pred(wT, r.L)), sdT = Math.sqrt(resT.reduce((s, e) => s + e * e, 0) / (resT.length - 4));
const back = test.map(r => { const p = pred(wT, r.L); return { d: r.d, dirOk: Math.abs(r.y) < FLAT ? null : Math.sign(p) === Math.sign(r.y), inZone: Math.abs(r.y - p) <= K * sdT }; });
const wAll = fit(rows.map(r => r.L), rows.map(r => r.y)), resA = rows.map(r => r.y - pred(wAll, r.L)), sd = Math.sqrt(resA.reduce((s, e) => s + e * e, 0) / (resA.length - 4));
const U = { feats: ['es', 'eu', 'nk'], w: wAll, sd, days: rows.length, back };
if (existsSync('outlook-model.json')) { const m = JSON.parse(readFileSync('outlook-model.json', 'utf8')); m.U = U; writeFileSync('outlook-model.json', JSON.stringify(m)); console.log('model U added'); }
else writeFileSync('outlook-model-us.json', JSON.stringify(U));
