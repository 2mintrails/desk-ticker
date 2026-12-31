// UI check (needs DESK_KEY, the automatic checks' key, or the app stays on its unlock screen): opens the app with live data on iPhone sizes, in every theme, steps through every slide and flags text that is
// cut off (sticks out of its card or the screen). Screenshots of every slide are saved to shots/ for a look-over.
// Run: node tools/ui-check.mjs [url]   (CI: .github/workflows/ui-check.yml)
import { chromium, webkit } from 'playwright';
import fs from 'fs';
const URL = process.argv[2] || 'http://localhost:8080/index.html';
const LOOKS = process.env.LOOKS ? process.env.LOOKS.split(',') : ['ambient', 'swiss', 'retro', 'calm', 'anime', 'xsnow'];
// Shivam's iPhone only, portrait and landscape (27 Nov 2026: other phone sizes dropped to keep the check quick)
const SIZES_ALL = [['iphone-396x859', 396, 859], ['landscape-859x396', 859, 396]];
const SIZES = process.env.SIZES ? SIZES_ALL.filter(x => process.env.SIZES.split(',').some(k => x[0].includes(k))) : SIZES_ALL;
const ENGINES = (process.env.ENGINES || 'webkit,chromium').split(',');
fs.mkdirSync('shots', { recursive: true });
const problems = [], known = [];
// problems already known and parked (reported, but they don't fail the check). Remove a line once it's fixed.
const KNOWN = [
  { look: /./, sz: '859x396', slide: /Nifty 50/, why: 'Nifty mood line cut off in landscape on long-summary days (Shivam: not a priority, 30 Nov 2026)' },
];
for (const eng of ENGINES) {
  const b = await (eng === 'webkit' ? webkit : chromium).launch();
  for (const look of LOOKS) for (const [sz, w, h] of SIZES) {
   for (let attempt = 1; attempt <= 2; attempt++) { try {
    var ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: eng !== 'webkit' ? true : undefined, hasTouch: true, timezoneId: 'Asia/Kolkata' });
    await ctx.addInitScript(([l, k, home, pl]) => { try { localStorage.setItem('deskTickerLook', l); localStorage.setItem('deskTickerBoot', '0');   // the test's quick reloads must not trip the app's crash guard (it would switch to Ambient)
      if (k) localStorage.setItem('deskTickerKey', k);
      localStorage.setItem('deskTickerHome', JSON.stringify(home)); if (pl) localStorage.setItem('deskTickerDev', JSON.stringify({ plst: pl })); } catch (e) {} }, [look, process.env.DESK_KEY || '', { lat: 12.97, lon: 77.59, name: 'Bengaluru' }, process.env.PLST || '']);
    const pg = await ctx.newPage(); const errs = [];
    pg.on('pageerror', e => { if (!/access control|Load failed|Failed to fetch|NetworkError/i.test(e.message)) errs.push(e.message); });   // other sites refusing the test machine is not an app fault
    await pg.goto(URL + (URL.includes('?') ? '&' : '?') + '_=' + Date.now()); await pg.waitForTimeout(5000);
    // the first load fetches your watchlist from the server and the app reloads once to build its slides; check the settled page
    await pg.waitForFunction(() => !!localStorage.getItem('deskTickerFeed'), null, { timeout: 20000 }).catch(() => {});
    await pg.reload(); await pg.waitForTimeout(5000);
    const got = await pg.evaluate(() => typeof LOOK === 'string' ? LOOK : '?');
    if (got !== look) problems.push({ eng, look, sz, slide: '(page)', bad: ['wrong theme loaded: ' + got] });
    // at night the app shows only its clock, which would leave nothing to check: use the day's slides then (28 Dec 2026).
    // The S&P slide lives in the US stock mode, so it is added at the end of the round.
    const n = await pg.evaluate(() => { if (mode === 'night') { modeNow = () => 'day'; applyMode(true, true); } applyMode = () => {}; clearInterval(timer);
      for (const q of ['#sparkSvg', '#spxSvg']) { const s = allSlides.find(x => x.querySelector(q)); if (s && !slides.includes(s)) slides = slides.concat([s]); }
      if (typeof skOn === 'function' && skOn()) slides = slides.concat(allSlides.filter(s => s._sk && !slides.includes(s))); return slides.length; });      // the stock slides of both markets, also those that found no prices
    console.log(`slides: ${eng} ${look} ${sz} ${n}`); if (n < 5) problems.push({ eng, look, sz, slide: '(page)', bad: ['only ' + n + ' slides to check'] });
    for (let k = 0; k < n; k++) {
      const title = await pg.evaluate(k => { idx = k; show(k); clearInterval(timer); return slides[k].dataset.title || ('slide ' + k); }, k);
      await pg.waitForTimeout(900);
      const bad = await pg.evaluate(() => {
        const out = [], sl = document.querySelector('.slide.active'), vw = innerWidth, vh = innerHeight;
        if (!sl) return out;
        const clipAnc = el => { for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) { const cs = getComputedStyle(p); if (cs.overflow !== 'visible' || cs.overflowY !== 'visible' || cs.overflowX !== 'visible') return p; } return null; };
        for (const el of sl.querySelectorAll('*')) {
          if (!el.childNodes.length || ![...el.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) continue;   // elements that hold text
          const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none' || +cs.opacity === 0) continue;
          const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
          if (el.closest('[hidden], .mevl, .ticker, .marquee, .tape')) continue;
          // never print the text itself (it can be a stock name and these logs are public): say what kind of element it is
          const c1 = e => (e && typeof e.className === 'string' && e.className.trim()) ? '.' + e.className.trim().split(/\s+/)[0] : '';
          const host = el.parentElement && el.parentElement.closest('[class]');
          const t = el.tagName.toLowerCase() + c1(el) + (host ? ' in ' + host.tagName.toLowerCase() + c1(host) : ''), a = clipAnc(el);
          if (a) { const q = a.getBoundingClientRect(); if (r.top < q.top - 2 || r.bottom > q.bottom + 2 || r.left < q.left - 2 || r.right > q.right + 2) out.push('cut off by its box: "' + t + '" (' + [['top', q.top - r.top], ['bottom', r.bottom - q.bottom], ['left', q.left - r.left], ['right', r.right - q.right]].filter(x => x[1] > 2).map(x => x[0] + ' ' + Math.round(x[1]) + 'px').join(', ') + ' past ' + a.tagName.toLowerCase() + c1(a) + ')'); }
          if (r.bottom > vh + 1 || r.right > vw + 1 || r.top < -1) out.push('off screen: "' + t + '"');
          if (cs.whiteSpace === 'nowrap' && cs.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 2 && cs.overflow !== 'visible') out.push('text too long: "' + t + '"');
        }
        return [...new Set(out)].slice(0, 8);
      });
      // Nifty / S&P in Ambient: the words are in a drawing, in four views; no two may touch, none may leave the screen (prints which view, never a price)
      const ix = await pg.evaluate(() => typeof ixSky === 'function' && ixSky() && [IXV, ...IX_VIEWS.map(v => v[0])]);
      if (look === 'ambient' && !ix && /Nifty 50|S&P 500/.test(title)) bad.push('the index views did not come on');
      if (ix) { for (const v of ix.slice(1)) {
        bad.push(...await pg.evaluate(v => { const real = daylightNow; daylightNow = () => !real(); ixKey = ''; ixView(); daylightNow = real; ixKey = ''; ixSet(v); const out = [], T = [...document.querySelectorAll('#ixCity text')].map((e, i) => ['text ' + i, e.getBoundingClientRect()]);
          if (T.length < 6) out.push(v + ' view: only ' + T.length + ' texts');
          for (const [n, q] of [['switch', '#ixSw'], ['dots', '#bars'], ['gear', '#gearBtn'], ['slide name', '#pill'], ['clock', '.time']]) { const e = document.querySelector(q); if (e) T.push(['[' + n + ']', e.getBoundingClientRect()]); }
          T.forEach(([t, a], i) => { if (a.width && (a.left < 0 || a.right > innerWidth || a.top < 0 || a.bottom > innerHeight)) out.push(v + ' view: off screen ' + t);
            T.slice(i + 1).forEach(([u, c]) => { if (t[0] === '[' && u[0] === '[') return; if (a.left < c.right - 1 && c.left < a.right - 1 && a.top + a.height * .14 < c.bottom - c.height * .14 && c.top + c.height * .14 < a.bottom - a.height * .14) out.push(v + ' view: ' + t + ' touches ' + u); }); });
          return out.slice(0, 4); }, v));
        await pg.waitForTimeout(150); await pg.screenshot({ path: `shots/${eng}-${look}-${sz}-${String(k).padStart(2, '0')}-${v}.png` }); }
        await pg.evaluate(v => ixSet(v), ix[0]); console.log(`index views checked: ${eng} ${sz} [${title}] ${ix.length - 1}`); }
      // stock slides in Ambient (one drawing each): by day and by night, no two texts may touch and none may leave the screen (prints a number, never a name or price)
      const sk = await pg.evaluate(() => typeof skSlide === 'function' && skSlide() ? skSlide()._sk.k : '');
      if (sk === 'news' && await pg.evaluate(() => !!slides[idx].dataset.empty)) console.log(`no stories right now, slide stays hidden: ${title}`);
      else if (sk) { for (const day of [true, false]) { bad.push(...await pg.evaluate(day => { const real = daylightNow; daylightNow = () => day; skKey = ''; skView(); applyLight(false); const out = [], w = day ? 'day' : 'night', T = [...document.querySelectorAll('#skCity text:not(.lg)')].map((e, i) => ['text ' + i, e.getBoundingClientRect()]);
          if (slides[idx].dataset.empty) out.push('stock slide has no prices'); else if (T.length < 6) out.push(w + ': only ' + T.length + ' texts'); if (isLight !== day) out.push(w + ': header has the wrong colours');
          for (const [n, q] of [['dots', '#bars'], ['gear', '#gearBtn'], ['slide name', '#pill'], ['clock', '.time']]) { const e = document.querySelector(q); if (e) T.push(['[' + n + ']', e.getBoundingClientRect()]); }
          T.forEach(([t, a], i) => { if (a.width && (a.left < 0 || a.right > innerWidth || a.top < 0 || a.bottom > innerHeight)) out.push(w + ': off screen ' + t);
            T.slice(i + 1).forEach(([u, c]) => { if (t[0] === '[' && u[0] === '[') return; if (a.left < c.right - 1 && c.left < a.right - 1 && a.top + a.height * .16 < c.bottom - c.height * .16 && c.top + c.height * .16 < a.bottom - a.height * .16) out.push(w + ': ' + t + ' touches ' + u); }); });
          daylightNow = real; return out.slice(0, 4); }, day)); }
        await pg.evaluate(() => { skKey = ''; skView(); applyLight(false); }); console.log(`stock slide checked day and night: ${eng} ${sz} [${title}]`); }
      const f = `shots/${eng}-${look}-${sz}-${String(k).padStart(2, '0')}.png`;
      await pg.screenshot({ path: f });
      if (bad.length) { const kn = KNOWN.find(x => (x.look instanceof RegExp ? x.look.test(look) : x.look === look) && sz.includes(x.sz) && x.slide.test(title));
        (kn ? known : problems).push({ eng, look, sz, slide: title, bad, shot: f, why: kn && kn.why }); }
    }
    // the stock pop-up in Ambient: every stock, every tab, day and night: nothing empty, cut off or without a source (prints counts and a stock's position, never a name or price)
    if (look === 'ambient') { const pop = await pg.evaluate(async () => { const out = [], tags = {}, L = W_IN.concat(W_US.filter(x => !/^INDEX/.test(x.sym))).map(x => x.sym), wait = ms => new Promise(r => setTimeout(r, ms)), realF = dsFetch, realD = daylightNow; let tabs = 0, dated = 0, news = 0, sources = 0, charts = 0;
        const look1 = (w, idx) => { const el = document.getElementById('dsheet'), P = idx ? [null] : [...el.querySelectorAll('.k-pn')]; if (!idx && P.length !== 4) out.push(w + ' has ' + P.length + ' tabs');
          P.forEach((p, i) => { if (p) { el.querySelectorAll('.k-tb button')[i].click(); tabs++; } const R = p || el.querySelector('.k-s'), n = w + ' tab ' + (i + 1);
            if (/undefined|NaN|\bnull\b|Infinity|Not available right now|publisher not given/.test(R.textContent)) out.push(n + ': a missing value on show');
            for (const c of R.querySelectorAll('.k-c')) if (!c.querySelector('.k-src') && !/arrive|Fewer than|lists no|No headlines|Both can be true/.test(c.textContent)) out.push(n + ': a block without its source');
            sources += R.querySelectorAll('.k-src').length; if (R.scrollWidth > R.clientWidth + 1) out.push(n + ': wider than its box');
            for (const e of el.querySelectorAll('.k-h, .k-h *, .k-rg *, .k-tb *, .k-ln, .k-ro, .k-yr')) { const r = e.getBoundingClientRect(); if (r.width && (r.left < -1 || r.right > innerWidth + 1)) { out.push(n + ': off screen'); break; } } });
          if (!idx) { dated += el.querySelectorAll('.k-e').length; news += el.querySelectorAll('.k-w').length; const b = el.querySelector('.k-p0 .k-big'); if (b) tags[b.textContent] = (tags[b.textContent] || 0) + 1; } };
        dsFetch = () => Promise.resolve(null); for (let i = 0; i < L.length; i++) { daylightNow = () => i % 2 === 0; dsStock(L[i]); await wait(30); look1('stock ' + (i + 1)); }
        dsFetch = realF; daylightNow = realD; for (const [w, y] of [['first stock', W_IN[0].sym], ['last stock', L[L.length - 1]], ['Nifty', 'INDEXNSE:NIFTY_50'], ['S&P', 'INDEXSP:.INX']]) { dsStock(y); await wait(4500); look1(w, /^INDEX/.test(y));
          const g = [...document.querySelectorAll('#dsheet .k-rg em')].map(e => e.textContent); if (g.some(t => !/%/.test(t))) out.push(w + ': ' + g.filter(t => !/%/.test(t)).length + ' of 4 charts missing'); else charts++; if (!document.querySelector('#dsheet .k-bar')) out.push(w + ': no 1-year range'); }
        dsHide(); return { n: L.length, tabs, sources, dated, news, charts, tags, out: [...new Set(out)].slice(0, 12) }; });
      console.log(`stock pop-up checked: ${eng} ${sz} ${pop.n} stocks, ${pop.tabs} tabs, ${pop.sources} source lines, ${pop.news} headlines, ${pop.dated} dates, ${pop.charts} of 4 charts, signals ${JSON.stringify(pop.tags)}`);
      if (pop.out.length) problems.push({ eng, look, sz, slide: 'stock pop-up', bad: pop.out }); }
    // the weather pop-up in Ambient with live weather: every hour of the city, every tab, day and night
    if (look === 'ambient') { const w = await pg.evaluate(async () => { const out = [], wait = ms => new Promise(r => setTimeout(r, ms)), real = daylightNow; let hours = 0, days = 0, src = 0; if (!WX2) return { out: ['no weather loaded'] };
        for (const day of [true, false]) { daylightNow = () => day; dsWeather(); for (let k = 0; k < (day ? 60 : 4) && !(k > 3 && KW.done); k++) await wait(250); const el = document.getElementById('dsheet'), n = day ? 'day' : 'night'; if (!el.querySelector('.kw-c')) { out.push(n + ': did not open'); continue; }
          const T = () => el.querySelector('.kw-t').textContent; hours = KW.D.L.length; for (let i = 0; i < hours; i++) { KW.hit = i; kwDraw(); if (/…|undefined|NaN|null/.test(T())) { out.push(n + ' hour ' + i + ': a value is missing'); break; } if (!el.querySelector('.kw-c canvas')) { out.push(n + ': no city'); break; } } KW.hit = 0; kwDraw();
          [...el.querySelectorAll('.k-pn')].forEach((x, i) => { el.querySelectorAll('.k-tb button')[i].click(); const t = n + ' tab ' + (i + 1); if (/undefined|NaN|\bnull\b|Infinity|ot available|not arrived|Loading|…/.test(x.textContent)) out.push(t + ': something is missing'); if (x.scrollWidth > x.clientWidth + 1) out.push(t + ': wider than its box'); for (const c of x.querySelectorAll('.k-c')) if (!c.querySelector('.k-src')) out.push(t + ': a block without its source'); src += x.querySelectorAll('.k-src').length; });
          for (const e of el.querySelectorAll('.k-h, .k-h *, .kw-t *, .k-tb *, .kw-g *, .kw-l, .kw-d *')) { const r = e.getBoundingClientRect(); if (r.width && (r.left < -1 || r.right > innerWidth + 1)) { out.push(n + ': off screen'); break; } } days = el.querySelectorAll('.kw-d').length; }
        daylightNow = real; dsHide(); if (hours < 20) out.push('only ' + hours + ' hours'); if (days !== 7) out.push(days + ' days instead of 7'); const airH = KW.D.L.filter(p => p.a != null).length, md = wxMetDays ? wxMetDays.d : null; if (!md || md.time.length < 6 || md.temperature_2m_max.some((v, i) => !(v >= md.temperature_2m_min[i]))) out.push('the backup days are missing or odd'); return { airH, md: md ? md.time.length : 0, by: (el0 => (el0.textContent.match(/(Open-Meteo|MET Norway) daily/) || [''])[0])(document.querySelector('#dsheet .k-p2')), hours, days, src, got: (KW.log || ['never asked']).join(', '), out: [...new Set(out)] }; });
      console.log(`weather pop-up checked: ${eng} ${sz} ${w.hours} hours, ${w.days} days, ${w.src} source lines, air for ${w.airH} hours, days from ${w.by || 'nobody'}, backup days ${w.md}; ${w.got}`); if (w.out.length) problems.push({ eng, look, sz, slide: 'weather pop-up', bad: w.out }); await pg.waitForTimeout(300); }
    // vision board: sample drawings only (this check may not read the real board), 1 to 6 of them; nothing cut off, over the header or over the dots
    { const V = await pg.evaluate(async () => { const out = [], wait = ms => new Promise(r => setTimeout(r, ms)), was = VB.items, s0 = slides, i0 = idx, sl = allSlides.find(s => s.dataset.vb); let n = 0; VB.busy = true; if (vbReady().length !== was.length) out.push('a picture is missing');      // the rotation is held still by this check, so the slide is put up by hand
        try { slides = [sl]; idx = 0; for (const k of [1, 2, 3, 4, 5, 6]) { VB.items = Array.from({ length: k }, (_, i) => ({ id: '', k: i, t: 'Sample words here', l: 'By some date' })); vbKey = ''; if (vbReady().length !== k) out.push(k + ': not all are ready'); show(0); await wait(120); const g = document.querySelector('#vbLay .vbg'), one = document.querySelector('#vbLay .vbt'), h = document.querySelector('header').getBoundingClientRect(), b = document.getElementById('bars').getBoundingClientRect(), P = [...document.querySelectorAll('#vbLay .vbp')].map(e => e.getBoundingClientRect());
          if (P.length !== k) out.push(k + ': shows ' + P.length); if (k === 1 ? !one || one.getBoundingClientRect().bottom > b.top + 1 : !g || g.getBoundingClientRect().top < h.bottom - 3 || g.getBoundingClientRect().bottom > b.top + 1 || P.some(r => r.width < 60 || r.height < 60)) out.push(k + ': over the header or the dots, or too small');
          for (const e of document.querySelectorAll('#vbLay span, #vbLay b')) if (e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).display !== 'inline') out.push(k + ': words cut off'); n++; } }
        finally { VB.items = was; VB.busy = false; vbKey = ''; slides = s0; idx = i0; show(idx); } return { n, out: [...new Set(out)] }; });
      console.log(`vision board checked: ${eng} ${look} ${sz} ${V.n} layouts`); if (V.out.length) problems.push({ eng, look, sz, slide: 'vision board', bad: V.out }); await pg.waitForTimeout(300); }
    // my week: made-up goals and tasks only (this check may not read the real ones, and nothing is sent): empty, the list, by goal, past weeks and every sheet, day and night
    { const Q = await pg.evaluate(async () => { const out = [], wait = ms => new Promise(r => setTimeout(r, ms)), d0 = WK.d, s0 = slides, i0 = idx, net = srv, real = daylightNow; let n = 0; srv = () => Promise.reject(new Error('read-only')); WK.wait = 1;
        const E = { start: wkMonday(), goals: [], tasks: [], past: [] }, G = ['Finish the insurance paperwork', 'Exercise 4 times', 'Read 3 chapters', 'Home and errands', 'A fifth goal with a long name to it here'].map((t, i) => ({ id: 'goal0' + i, t })), F = { start: wkMonday(), goals: G, tasks: Array.from({ length: 14 }, (_, i) => ({ id: 'task' + (10 + i), g: G[i % 5].id, t: i % 3 ? 'Sample task' : 'A longer sample task that needs more than one line', d: i % 7, s: i % 3 })).concat(Array.from({ length: 7 }, (_, i) => ({ id: 'rept0' + i, g: '', t: 'A sample task on every day', d: i, s: 0, r: 'series1', k: true }))), rep: [{ id: 'series1', t: 'A sample task on every day', g: '', m: 127, k: true }], past: [58, 64, 50, 82, 77, 60, 100, 0].map((p, i) => ({ start: wkMonday(-7 * (8 - i)), plan: 50, done: p / 2, moved: 1, dropped: 1, goals: 5, reached: 2 })) };
        const see = t => { n++; for (const box of [document.getElementById('wk'), document.getElementById('wkPop')]) { if (box.hidden) continue; if (/undefined|NaN|\bnull\b|Invalid Date/.test(box.textContent)) out.push(t + ': something is missing');
            for (const e of box.querySelectorAll('*')) { if (e.closest('svg') && e.tagName !== 'svg' || !e.checkVisibility()) continue; const r = e.getBoundingClientRect(), c = getComputedStyle(e), q = e.parentElement.getBoundingClientRect(), w = (e.className && e.className.baseVal === undefined && e.className) || e.tagName; if (r.width && (r.left < -1 || r.right > innerWidth + 1)) { out.push(t + ': off screen (' + w + ')'); break; }
              if (e.tagName === 'svg') { if (r.top < q.top - 2 || r.left < q.left - 2 || r.bottom > q.bottom + 2) { out.push(t + ': a mark is out of place'); break; } continue; }
              if (e.clientWidth && e.scrollWidth > e.clientWidth + 2 && c.display !== 'inline' && c.textOverflow !== 'ellipsis' && e.tagName !== 'INPUT') { out.push(t + ': wider than its box (' + w + ')'); break; } if (/wk-[sg]\b/.test(e.className) && e.scrollHeight > e.clientHeight + 3) { out.push(t + ': cut off (' + w + ')'); break; } } } };
        try { slides = [allSlides.find(s => s.dataset.wk)]; idx = 0; for (const day of [true, false]) { daylightNow = () => day; const N = day ? 'day' : 'night'; for (const [t, d, f] of [['empty', E], ['list', F], ['by goal', F, () => { WK.tab = 'goal'; }], ['past weeks', F, () => { WK.past = true; }]]) { WK.d = d; WK.tab = 'today'; WK.past = false; if (f) f(); wkKey = ''; show(0); wkView(); await wait(40); see(N + ' ' + t); }
            WK.past = false; for (const f of [{ k: 'plan', g: ['', '', ''] }, { k: 'task', t: '', g: '', ng: true, d: wkToday() }, { k: 'task', t: '', g: '', gk: true, d: 0, m: true, wr: true, ds: [0, 1, 2, 3, 4, 5, 6] }, { k: 'task', id: 'rept02', t: 'Sample', g: '', d: 2, ser: 'series1', m: true, ds: [1, 2, 3] }, { k: 'goal', id: 'goal01', t: 'Sample' }, { k: 'review', to: {}, keep: [], start: wkMonday(7) }]) { wkSheet(f); await wait(20); see(N + ' sheet ' + f.k); document.getElementById('wkPop').hidden = true; } } }
        finally { document.getElementById('wkPop').hidden = true; document.getElementById('wkPop').textContent = ''; WK.form = null; WK.d = d0; WK.tab = 'today'; WK.wait = 0; daylightNow = real; srv = net; slides = s0; idx = i0; wkKey = ''; show(idx); clearInterval(timer); } return { n, out: [...new Set(out)] }; });
      console.log(`my week checked: ${eng} ${look} ${sz} ${Q.n} views`); if (Q.out.length) problems.push({ eng, look, sz, slide: 'my week', bad: Q.out }); await pg.waitForTimeout(300); }
    // reminders over the running slide, and the next-task strip: made-up tasks and sample drawings only, nothing is sent
    { const R = await pg.evaluate(async () => { const out = [], wait = ms => new Promise(r => setTimeout(r, ms)), d0 = WK.d, b0 = VB.items, g0 = rmGet, net = srv, real = daylightNow, s0 = localStorage.getItem('deskTickerRemindPic'); let n = 0; srv = () => Promise.reject(new Error('read-only')); WK.wait = 1; VB.busy = true;
        const cut = (t, sel) => { n++; const box = document.querySelector(sel); if (box.hidden) { out.push(t + ': did not show'); return; } if (/undefined|NaN|\bnull\b/.test(box.textContent)) out.push(t + ': something is missing'); const q = box.getBoundingClientRect(); if (q.top < 0 || q.bottom > innerHeight + 1 || q.left < -1 || q.right > innerWidth + 1) out.push(t + ': off screen'); for (const e of box.querySelectorAll('*')) { if (e.closest('svg') || !e.checkVisibility()) continue; const c = getComputedStyle(e); if (e.clientWidth && e.scrollWidth > e.clientWidth + 2 && c.display !== 'inline' && c.textOverflow !== 'ellipsis') { out.push(t + ': wider than its box'); break; } } };
        try { WK.d = { start: wkMonday(), goals: [{ id: 'goal01', t: 'A goal with quite a long name here' }], past: [], tasks: Array.from({ length: 6 }, (_, i) => ({ id: 'task0' + i, g: 'goal01', t: 'A longer sample task that needs more than one line', d: wkToday(), s: i === 5 ? 2 : 0, k: true })) }; VB.items = [{ id: '', k: 1, t: 'Sample words here', l: 'By some date' }];
          for (const day of [true, false]) { daylightNow = () => day; const N = day ? 'day ' : 'night '; for (const k of ['am', 'mid', 'eve']) { rmShow(k); await wait(560); cut(N + k, '#rmBox'); rmClose(); } } rmPhoto(); cut('photo', '#rmPh'); rmClose(); daylightNow = real;
          rmGet = k => k === 'strip' ? true : g0(k); const bar = () => document.getElementById('bars').getBoundingClientRect().bottom, b1 = bar(); rmStrip(); await wait(400); const on = !wkOn() && wkWhen() === 'now'; if (on) { cut('strip', '#rmSt'); if (bar() > document.getElementById('rmSt').getBoundingClientRect().top + 2 || bar() >= b1) out.push('strip: covers the dots'); } }
        finally { rmGet = g0; rmClose(); WK.d = d0; VB.items = b0; VB.busy = false; WK.wait = 0; daylightNow = real; srv = net; rmStrip(); clearInterval(timer); if (s0 == null) localStorage.removeItem('deskTickerRemindPic'); else localStorage.setItem('deskTickerRemindPic', s0); wkKey = vbKey = ''; } await wait(350); return { n, out: [...new Set(out)] }; });
      console.log(`reminders checked: ${eng} ${look} ${sz} ${R.n} views`); if (R.out.length) problems.push({ eng, look, sz, slide: 'reminders', bad: R.out }); await pg.waitForTimeout(300); }
    // Settings: every section, day and night, and the search box. Read-only: anything that would save is refused here, so the shared settings can't change (prints counts only)
    { const S = await pg.evaluate(async () => { const out = [], wait = ms => new Promise(r => setTimeout(r, ms)), real = daylightNow, net = srv; let secs = 0, found = 0; srv = (u, o) => o && o.method && o.method !== 'GET' ? Promise.reject(new Error('read-only')) : net(u, o);
        try { for (const day of [true, false]) { daylightNow = () => day; document.getElementById('gearBtn').click(); await wait(300); const w = document.getElementById('setWrap'), root = document.getElementById('setPanel'), n = day ? 'day' : 'night'; if (w.hidden) { out.push(n + ': did not open'); continue; }
          const see = t => { if (/undefined|NaN|\bnull\b|\[object|Invalid Date/.test(root.textContent)) out.push(t + ': something is missing'); for (const e of root.querySelectorAll('*')) { if (e.closest('svg') || !e.checkVisibility()) continue; const r = e.getBoundingClientRect(), c = getComputedStyle(e); if (r.width && (r.left < -1 || r.right > innerWidth + 1)) { out.push(t + ': off screen'); break; } if (e.clientWidth && e.scrollWidth > e.clientWidth + 2 && c.display !== 'inline' && c.textOverflow !== 'ellipsis' && e.tagName !== 'INPUT') { out.push(t + ': wider than its box (' + (e.className || e.tagName) + ')'); break; } } };
          see(n + ' first page'); for (const k of ST_ORD) { stGo(k); await wait(30); see(n + ' section ' + k); if (!document.querySelector('#stPane .st-c')) out.push(n + ' section ' + k + ' is empty'); secs++; }
          for (const q of stIndex()) { stGo(q[1], q[2]); if (document.querySelector('.st-hl')) found++; else out.push('search leads nowhere: ' + q[0]); } root.querySelector('[data-act=close]').click(); if (!w.hidden) out.push(n + ': did not close'); } }
        finally { daylightNow = real; srv = net; } return { secs, found, out: [...new Set(out)] }; });
      console.log(`settings checked: ${eng} ${look} ${sz} ${S.secs} sections, ${S.found} search results`); if (S.out.length) problems.push({ eng, look, sz, slide: 'settings', bad: S.out }); await pg.waitForTimeout(300); }
    if (errs.length) problems.push({ eng, look, sz, slide: '(page)', bad: errs.slice(0, 5).map(e => 'script error: ' + e) });
    await ctx.close(); break;
   } catch (e) {
     console.log(`CRASH ${eng} ${look} ${sz} attempt ${attempt}: ${String(e.message).split('\n')[0]}`);
     if (attempt === 2) problems.push({ eng, look, sz, slide: '(page)', bad: ['page crashed twice: ' + String(e.message).split('\n')[0]] });
   } }
  }
  await b.close();
}
fs.writeFileSync('shots/report.json', JSON.stringify({ problems, known }, null, 1));
for (const p of known) console.log(`KNOWN ${p.eng} ${p.look} ${p.sz} [${p.slide}] ${p.why}`);
console.log(problems.length ? 'PROBLEMS ' + problems.length : 'ALL CLEAR');
for (const p of problems) console.log(`PROB ${p.eng} ${p.look} ${p.sz} [${p.slide}] ${p.bad.join(' | ')}`);
process.exit(problems.length ? 1 : 0);
