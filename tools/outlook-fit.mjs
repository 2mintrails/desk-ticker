// Fits the "likely opening zone" for the Nifty 50 from free Yahoo data (no personal data anywhere in here).
// How the Nifty opened (open vs previous close) is compared with what moved overnight:
//   es    S&P 500 futures (ES=F), change since the Indian close (3:30 PM IST)
//   brent Brent crude (BZ=F), same window            inr  USD/INR (INR=X), same window
//   nk    Nikkei 225 today so far                      hs   Hang Seng today so far
// Two models: A for the early morning (before Asia opens, read at 5:30 AM IST), B once Asia is trading (read at 9:00 AM IST).
// Prints the fit and a backtest; writes outlook-model.json. Node 20+.
import { writeFileSync } from 'node:fs';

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
const H = 3600e3, istDay = t => new Date(t + 5.5 * H).toISOString().slice(0, 10), utc = (day, hh, mm = 0) => Date.parse(day + 'T00:00:00Z') + hh * H + mm * 60e3;
// last close of a bar that started before t (the price someone looking at t would see)
const at = (bars, t) => { let lo = 0, hi = bars.length - 1, best = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m].t < t) { best = bars[m]; lo = m + 1; } else hi = m - 1; } return best && t - best.t < 4 * 86400e3 ? best.c : null; };
// "today so far" for an Asian index: price at t vs the last close before that day's session (sessions start after 00:00 UTC)
const today = (bars, t) => { const d0 = Date.parse(new Date(t).toISOString().slice(0, 10) + 'T00:00:00Z'), prev = at(bars, d0), now = at(bars, t);
  const traded = bars.some(b => b.t >= d0 && b.t < t); return traded && prev && now ? now / prev - 1 : 0; };

const nifty = await chart('^NSEI', '2y', '1d');
const H1 = {}; for (const s of ['ES=F', 'BZ=F', 'INR=X', '^N225', '^HSI']) H1[s] = await chart(s, '2y', '1h');
const start = Math.max(...Object.values(H1).map(b => b[0].t));
const rows = [];
for (let i = 1; i < nifty.length; i++) {
  const d = istDay(nifty[i].t), prevDay = istDay(nifty[i - 1].t), y = nifty[i].o / nifty[i - 1].c - 1, ref = utc(prevDay, 10);
  if (ref < start || !isFinite(y) || Math.abs(y) > 0.06) continue;
  const since = (s, t) => { const a = at(H1[s], ref), b = at(H1[s], t); return a && b ? b / a - 1 : null; };
  const tA = utc(d, 0), tB = utc(d, 3, 30);
  const A = [since('ES=F', tA), since('BZ=F', tA), since('INR=X', tA)];
  const B = [since('ES=F', tB), since('BZ=F', tB), since('INR=X', tB), today(H1['^N225'], tB), today(H1['^HSI'], tB)];
  if (A.some(v => v == null) || B.some(v => v == null)) continue;
  rows.push({ d, y, A, B, prev: nifty[i - 1].c, open: nifty[i].o });
}
// least squares with an intercept and a small ridge, solved by Gaussian elimination
function fit(X, y, lam = 1e-6) {
  const n = X[0].length + 1, A = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  X.forEach((x, k) => { const v = [1, ...x]; for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) A[i][j] += v[i] * v[j]; A[i][n] += v[i] * y[k]; } });
  for (let i = 1; i < n; i++) A[i][i] += lam * X.length;
  for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < n; r++) if (r !== i) { const f = A[r][i] / A[i][i]; for (let c = i; c <= n; c++) A[r][c] -= f * A[i][c]; } }
  return A.map((r, i) => r[n] / r[i]);
}
const pred = (w, x) => w[0] + x.reduce((s, v, i) => s + v * w[i + 1], 0);
const K = 0.67, FLAT = 0.001, LAST = 20;
const report = (name, key, feats) => {
  const train = rows.slice(0, -LAST), test = rows.slice(-LAST);
  const w = fit(train.map(r => r[key]), train.map(r => r.y));
  const res = train.map(r => r.y - pred(w, r[key])), sd = Math.sqrt(res.reduce((s, e) => s + e * e, 0) / (res.length - feats.length - 1));
  const ybar = train.reduce((s, r) => s + r.y, 0) / train.length, ss = train.reduce((s, r) => s + (r.y - ybar) ** 2, 0), r2 = 1 - res.reduce((s, e) => s + e * e, 0) / ss;
  const dir = v => Math.abs(v) < FLAT ? 0 : Math.sign(v);
  const score = test.map(r => { const p = pred(w, r[key]); return { d: r.d, p, y: r.y, dirOk: Math.abs(r.y) < FLAT ? null : Math.sign(p) === Math.sign(r.y), inZone: Math.abs(r.y - p) <= K * sd }; });
  const wAll = fit(rows.map(r => r[key]), rows.map(r => r.y));        // the model actually used: every day
  console.log(`model ${name}: ${train.length} days, R² ${r2.toFixed(2)}, typical miss ±${(sd * 100).toFixed(2)}%`);
  console.log('  weights', ['const', ...feats].map((f, i) => f + ' ' + wAll[i].toFixed(3)).join(', '));
  console.log(`  last ${LAST} days (not used to fit): direction right ${score.filter(s => s.dirOk).length}/${score.filter(s => s.dirOk != null).length}, open inside zone ${score.filter(s => s.inZone).length}/${LAST}`);
  return { feats, w: wAll, sd, r2, days: rows.length, back: score.map(s => ({ d: s.d, dirOk: s.dirOk, inZone: s.inZone })) };
};
// walk-forward check on the last 120 days: each day predicted only from the days before it
for (const [key, feats] of [['A', 3], ['B', 5]]) {
  let dirN = 0, dirOk = 0, zone = 0, n = 0, maeM = 0, maeZ = 0;
  for (let i = rows.length - 120; i < rows.length; i++) {
    const tr = rows.slice(0, i), w = fit(tr.map(r => r[key]), tr.map(r => r.y));
    const res = tr.map(r => r.y - pred(w, r[key])), sd = Math.sqrt(res.reduce((s, e) => s + e * e, 0) / (res.length - feats - 1));
    const p = pred(w, rows[i][key]), y = rows[i].y; n++;
    maeM += Math.abs(y - p); maeZ += Math.abs(y); if (Math.abs(r_(y)) >= FLAT && Math.abs(p) >= FLAT) { dirN++; if (Math.sign(p) === Math.sign(y)) dirOk++; }
    if (Math.abs(y - p) <= K * sd) zone++;
  }
  console.log(`walk-forward ${key}, last ${n} days: direction right ${dirOk}/${dirN} (days where both moved ≥0.1%), inside zone ${zone}/${n}, avg miss ${(maeM / n * 100).toFixed(2)}% vs ${(maeZ / n * 100).toFixed(2)}% for "no change"`);
}
function r_(v) { return v; }
console.log(`${rows.length} trading days with complete data (${rows[0]?.d} → ${rows.at(-1)?.d})`);
const model = { at: new Date().toISOString(), k: K, flat: FLAT, A: report('A (early, 5:30 AM IST)', 'A', ['es', 'brent', 'inr']), B: report('B (Asia open, 9:00 AM IST)', 'B', ['es', 'brent', 'inr', 'nk', 'hs']) };
writeFileSync('outlook-model.json', JSON.stringify(model));
