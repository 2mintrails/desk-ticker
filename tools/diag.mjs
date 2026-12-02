// One-off: list every slide in the Indian and US stock modes, with a small screenshot of each (live data, Ambient, iPhone upright).
import { webkit } from 'playwright';
const URL = process.argv[2];
const b = await webkit.launch();
for (const [v, t] of [['in', '2026-12-02T11:00:00+05:30'], ['us', '2026-12-02T21:30:00+05:30']]) {
  const ctx = await b.newContext({ viewport: { width: 396, height: 859 }, deviceScaleFactor: 1, hasTouch: true, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(v => { try { localStorage.setItem('deskTickerLook', 'ambient'); localStorage.setItem('deskTickerView', v); } catch (e) {} }, v);
  const pg = await ctx.newPage();
  await pg.clock.setFixedTime(new Date(t));
  await pg.goto(URL + '?_=' + Date.now()); await pg.waitForTimeout(7000);
  const n = await pg.evaluate(() => { clearInterval(timer); return slides.length; });
  console.log(`=== ${v} slides=${n} secs=${await pg.evaluate(() => typeof SLIDE_SECONDS !== 'undefined' ? SLIDE_SECONDS : '?')}`);
  for (let i = 0; i < n; i++) {
    const info = await pg.evaluate(i => { show(i); clearInterval(timer); const s = slides[i]; return (s.dataset.title || '') + ' | tiles=' + s.querySelectorAll('.tile').length + ' | ' + s.className; }, i);
    await pg.waitForTimeout(700);
    console.log(`S ${v} ${i} ${info}`);
    const jpg = (await pg.screenshot({ type: 'jpeg', quality: 40 })).toString('base64');
    for (let k = 0; k < jpg.length; k += 3000) console.log(`IMG ${v}_${String(i).padStart(2, '0')} ${jpg.slice(k, k + 3000)}`);
  }
  await ctx.close();
}
await b.close();
