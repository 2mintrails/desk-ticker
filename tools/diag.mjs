// One-off: header screenshots (portrait + landscape) with live data, to plan where a pin button fits.
import { webkit } from 'playwright';
const URL = process.argv[2];
const b = await webkit.launch();
for (const [sz, w, h] of [['p', 396, 859], ['l', 859, 396]]) for (const look of ["ambient","anime","calm","retro","swiss","xmarket"]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: true, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(l => { try { localStorage.setItem('deskTickerLook', l); } catch (e) {} }, look);
  const pg = await ctx.newPage();
  await pg.clock.setFixedTime(new Date('2026-12-02T10:40:00+05:30'));
  await pg.goto(URL + '?_=' + Date.now()); await pg.waitForTimeout(6000);
  await pg.evaluate(() => { clearInterval(timer); const k = slides.findIndex(s => /Nifty 50/.test(s.dataset.title || '')); show(k < 0 ? 0 : k); clearInterval(timer); });
  await pg.waitForTimeout(500);
  if (process.env.LOCK) { await pg.evaluate(() => setLock(true, true)); await pg.waitForTimeout(400); }
  const rects = await pg.evaluate(() => [...document.querySelectorAll('header .left, header .right > *')].map(e => { const r = e.getBoundingClientRect(); return `${e.id || e.className} L${Math.round(r.left)} T${Math.round(r.top)} W${Math.round(r.width)} H${Math.round(r.height)} "${e.textContent.trim().slice(0, 40)}"`; }));
  console.log(`=== ${sz} ${look}`); rects.forEach(r => console.log('R ' + r));
  const jpg = (await pg.screenshot({ type: 'jpeg', quality: 60, clip: { x: 0, y: 0, width: w, height: Math.min(h, sz === 'p' ? 260 : 200) } })).toString('base64');
  for (let i = 0; i < jpg.length; i += 3000) console.log(`IMG ${sz}_${look} ${jpg.slice(i, i + 3000)}`);
  await ctx.close();
}
await b.close();
