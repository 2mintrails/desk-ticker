// Times the live app's start on WebKit (Shivam's iPhone size): page reloads, when the server's data is in, and when the Nifty day line
// starts at 9:15. Numbers only.
import { webkit } from 'playwright';
const b = await webkit.launch(), K = process.env.DESK_KEY || '';
for (const run of ['first open (nothing saved)', 'second open (saved data)']) {
  const ctx = run.startsWith('first') ? await b.newContext({ viewport: { width: 396, height: 859 } }) : ctx0;
  if (run.startsWith('first')) { globalThis.ctx0 = ctx; await ctx.addInitScript(k => { try { if (!localStorage.getItem('deskTickerKey')) localStorage.setItem('deskTickerKey', k); localStorage.setItem('deskTickerLook', 'ambient'); } catch (e) {} }, K); }
  const pg = await ctx.newPage(); let loads = 0; pg.on('load', () => loads++);
  const t0 = Date.now(); await pg.goto('https://2mintrails.github.io/desk-ticker/?_=' + t0);
  const at = {}; let last = '';
  for (let i = 0; i < 90; i++) {
    const s = await pg.evaluate(() => { try { const m = (CHARTS.nifty.mem || {}).pts || []; return { feed: !!FEED, from: dataFrom, n: m.length, first: m.length ? Math.round(m[0][0]) : null, slides: slides.length }; } catch (e) { return { err: String(e).slice(0, 60) }; } }).catch(e => ({ err: 'nav' }));
    const k = JSON.stringify(s); if (k !== last) { console.log(run, '·', ((Date.now() - t0) / 1000).toFixed(1) + 's', k); last = k; }
    if (s.feed && !at.feed) at.feed = Date.now() - t0;
    if (s.first === 0 && !at.line) { at.line = Date.now() - t0; break; }
    await new Promise(r => setTimeout(r, 500));
  }
  console.log(run, '→ page loads', loads, '· data in', at.feed ? (at.feed / 1000).toFixed(1) + 's' : 'never', '· line from 9:15', at.line ? (at.line / 1000).toFixed(1) + 's' : 'not in 45 s');
  await pg.close();
}
await b.close();
