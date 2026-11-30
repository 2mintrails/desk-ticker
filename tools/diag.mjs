// One-off diagnosis: Anime weather slide at several times of day; prints problems, box sizes and small JPEG screenshots (base64) to the log.
import { webkit } from 'playwright';
const URL = process.argv[2] || 'http://localhost:8080/index.html';
const TIMES = (process.env.TIMES || '06:30,16:30,18:15').split(',');
const SIZES = [['p', 396, 859], ['pf', 396, 859]];
const FIX = `@media (max-aspect-ratio: 13/10){ .wx2 .wx-top{grid-template-columns:minmax(0,1fr)} .wx2 .wx-main>div{min-width:0;flex:1 1 auto} .wx2 .wx-icon{font-size:clamp(40px,min(20vh,22vw),104px)} body.anime .wx2 .wx-temp{font-size:min(clamp(44px,22vh,112px),23vw)} }`;
const b = await webkit.launch();
for (const [sz, w, h] of SIZES) for (const t of TIMES) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, hasTouch: true, timezoneId: 'Asia/Kolkata' });
  await ctx.addInitScript(() => { try { localStorage.setItem('deskTickerLook', 'anime'); } catch (e) {} });
  const pg = await ctx.newPage();
  await pg.clock.setFixedTime(new Date(`2026-11-30T${t}:00+05:30`));
  await pg.goto(URL + '?_=' + Date.now()); await pg.waitForTimeout(6000);
  const info = await pg.evaluate(() => {
    clearInterval(timer);
    const k = slides.findIndex(s => s.dataset.wx);
    if (k < 0) return { err: 'no weather slide' }; show(k); clearInterval(timer); return { k, title: slides[k].dataset.title, cls: document.body.className };
  });
  if (sz === 'pf') await pg.addStyleTag({ content: FIX });
  await pg.waitForTimeout(1200);
  const meas = await pg.evaluate(() => {
    const sl = document.querySelector('.slide.active'), out = [];
    const walk = (el, d) => { if (d > 3) return; for (const c of el.children) { const r = c.getBoundingClientRect(); const cs = getComputedStyle(c); if (cs.display === 'none' || !r.height) continue;
      out.push(`${'  '.repeat(d)}${c.tagName.toLowerCase()}.${[...c.classList].join('.')} h=${Math.round(r.height)} top=${Math.round(r.top)} L=${Math.round(r.left)} R=${Math.round(r.right)} sw=${c.scrollWidth} cw=${c.clientWidth} gtc=${cs.gridTemplateColumns||''} fs=${cs.fontSize} sh=${c.scrollHeight} ch=${c.clientHeight} ov=${cs.overflow}`); walk(c, d + 1); } };
    walk(sl, 0); return out.slice(0, 70);
  });
  const bad = await pg.evaluate(() => { const out = [], sl = document.querySelector('.slide.active');
    const clip = el => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const cs = getComputedStyle(p); if (cs.overflow !== 'visible' || cs.overflowY !== 'visible') return p; } return null; };
    for (const el of sl.querySelectorAll('*')) { if (![...el.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) continue; const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect(); if (!r.height) continue; const a = clip(el); if (a) { const q = a.getBoundingClientRect(); if (r.bottom > q.bottom + 2 || r.top < q.top - 2) out.push('CUT "' + el.textContent.trim().slice(0, 40) + '" in .' + [...a.classList].join('.')); }
      if (r.bottom > innerHeight + 1) out.push('OFF "' + el.textContent.trim().slice(0, 40) + '"'); }
    return [...new Set(out)]; });
  console.log(`=== ${sz} ${t} ${JSON.stringify(info)}`); console.log('BAD ' + JSON.stringify(bad)); meas.forEach(m => console.log('M ' + m));
  const jpg = (await pg.screenshot({ type: 'jpeg', quality: 45 })).toString('base64');
  for (let i = 0; i < jpg.length; i += 3000) console.log(`IMG ${sz}_${t.replace(':', '')} ${jpg.slice(i, i + 3000)}`);
  await ctx.close();
}
await b.close();
