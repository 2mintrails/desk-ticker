// Impact test (14 Dec 2026): runs the server's own news judge (judgeHeadlines, taken from server/worker.js) on public headlines
// that name a Nifty 50 company (a public list, not the portfolio) through Workers AI, before the server change goes live.
// Shows each verdict with its likely-effect tag, plus counts, so the tags can be checked by eye.
import { readFileSync } from 'node:fs';
const src = readFileSync('server/worker.js', 'utf8');
const grab = re => { const m = src.match(re); if (!m) throw new Error('not found: ' + re); return m[0]; };
const code = grab(/const impCode = [\s\S]*?\n\};?\n/) + grab(/async function judgeHeadlines\(env, items, dbg\) \{[\s\S]*?\n\}\n/);
const { CLOUDFLARE_API_TOKEN: TOK, CLOUDFLARE_ACCOUNT_ID: ACC } = process.env;
const env = { AI: { run: async (model, body) => { const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/ai/run/${model}`, { method: 'POST', headers: { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); if (!j.success) throw new Error(JSON.stringify(j.errors).slice(0, 200)); return j.result; } } };
const judgeHeadlines = new Function('env', code + '\nreturn judgeHeadlines;')(env);
const FEEDS = ['https://economictimes.indiatimes.com/markets/stocks/news/rssfeeds/2146842.cms', 'https://economictimes.indiatimes.com/news/company/rssfeeds/2143429.cms', 'https://www.livemint.com/rss/companies',
  'https://www.business-standard.com/rss/companies-101.rss', 'https://www.thehindubusinessline.com/companies/feeder/default.rss', 'https://www.cnbctv18.com/commonfeeds/v1/cne/rss/business.xml'];
const N50 = { Reliance: /Reliance Industries|\bRIL\b/i, 'HDFC Bank': /HDFC Bank/i, 'ICICI Bank': /ICICI Bank/i, Infosys: /Infosys/i, TCS: /\bTCS\b|Tata Consultancy/i, SBI: /\bSBI\b(?! Life| Card)|State Bank of India/i,
  Airtel: /Airtel/i, ITC: /\bITC\b/, 'L&T': /\bL&T\b|Larsen/i, 'Axis Bank': /Axis Bank/i, 'Bajaj Finance': /Bajaj Finance/i, Maruti: /Maruti/i, 'M&M': /\bM&M\b|Mahindra & Mahindra/i, 'Sun Pharma': /Sun Pharma/i,
  'Tata Motors': /Tata Motors/i, NTPC: /\bNTPC\b/, 'Power Grid': /Power Grid/i, Titan: /\bTitan\b/i, Wipro: /Wipro/i, HCLTech: /HCL ?Tech/i, 'Adani Ports': /Adani Ports/i, 'Adani Enterprises': /Adani Enterprises/i,
  ONGC: /\bONGC\b/, 'Coal India': /Coal India/i, 'Tata Steel': /Tata Steel/i, Cipla: /Cipla/i, BEL: /\bBEL\b|Bharat Electronics/i, Trent: /\bTrent\b/, Eternal: /Eternal|Zomato/i, 'Kotak Bank': /Kotak Mahindra Bank/i };
const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;|&#8217;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const items = [], seen = new Set();
for (const u of FEEDS) { try { const x = await (await fetch(u, { headers: { 'User-Agent': 'Mozilla/5.0 (DeskTicker impact test)' }, signal: AbortSignal.timeout(15000) })).text();
  for (const m of x.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) { const t = dec((m[0].match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || ''); const k = t.toLowerCase().slice(0, 50); if (!t || seen.has(k)) continue; seen.add(k);
    const co = Object.entries(N50).filter(([, re]) => re.test(t)).map(([n]) => n); if (co.length === 1) items.push({ t, d: '', co }); } } catch {} }
const pick = items.slice(0, 45), dbg = [], v = await judgeHeadlines(env, pick, dbg);
const cnt = {}; let ans = 0;
pick.forEach((x, i) => { const r = v[i]; if (!r) return; ans++; const k = r.keep ? 'KEEP ' + (r.imp || 'no-tag') : 'DROP'; cnt[k] = (cnt[k] || 0) + 1;
  console.log(`${r.keep ? 'KEEP' : 'drop'} ${(r.imp || '').padEnd(2)} | ${r.why.padEnd(22)} | ${x.t.slice(0, 110)}`); });
console.log(`\n${pick.length} headlines, ${ans} answered · ` + Object.entries(cnt).map(([k, n]) => k + ' ' + n).join(' · '));
if (ans < pick.length / 2) console.log('raw: ' + dbg.join(' || ').slice(0, 600));
