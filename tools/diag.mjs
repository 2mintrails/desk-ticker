// One-off: the new portfolio list / range ladder and sector slides with live data, in a few themes, upright and sideways.
import { webkit } from 'playwright';
const URL = process.argv[2];
const b = await webkit.launch();
const runs = [['ambient', 'list', 'in', 396, 859], ['ambient', 'ladder', 'in', 396, 859], ['swiss', 'list', 'in', 396, 859], ['anime', 'list', 'in', 396, 859], ['ambient', 'list', 'in', 859, 396], ['ambient', 'list', 'us', 396, 859]];
for (const [look, sty, v, w, h] of runs) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: true, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(([look, sty, v]) => { try { localStorage.setItem('deskTickerLook', look); localStorage.setItem('deskTickerView', v); localStorage.setItem('deskTickerDev', JSON.stringify({ plist: sty })); } catch (e) {} }, [look, sty, v]);
  const pg = await ctx.newPage(); const errs = []; pg.on('pageerror', e => errs.push(String(e)));
  await pg.clock.setFixedTime(new Date(v === 'in' ? '2026-12-02T15:20:00+05:30' : '2026-12-02T21:30:00+05:30'));
  await pg.goto(URL + '?_=' + Date.now()); await pg.waitForTimeout(8000);
  const titles = await pg.evaluate(() => { clearInterval(timer); return slides.map(s => s.dataset.title); });
  console.log(`=== ${look} ${sty} ${v} ${w}x${h} slides=${titles.length} ${JSON.stringify(titles)} errs=${JSON.stringify(errs.slice(0, 2))}`);
  const want = v === 'in' ? [/Portfolio · India ·/, /^Sectors/] : [/Portfolio · US/];
  for (const re of want) {
    const k = await pg.evaluate(src => { const r = new RegExp(src); const k = slides.findIndex(s => r.test(s.dataset.title)); if (k >= 0) show(k); clearInterval(timer); return k; }, re.source);
    if (k < 0) continue; await pg.waitForTimeout(1500);
    if (look !== 'ambient' && re.source.startsWith('^Sec')) continue;
    if (sty === 'ladder' && re.source.startsWith('^Sec')) continue;
    const jpg = (await pg.screenshot({ type: 'jpeg', quality: 50 })).toString('base64');
    const tag = `${look}_${sty}_${v}_${w}_${re.source.startsWith('^Sec') ? 'sec' : 'pl'}`;
    for (let i = 0; i < jpg.length; i += 3000) console.log(`IMG ${tag} ${jpg.slice(i, i + 3000)}`);
  }
  await ctx.close();
}
await b.close();
