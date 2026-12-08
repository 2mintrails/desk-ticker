// Relevance test (demo for Shivam): Indian market headlines that name a Nifty 50 company (a public list — not his stocks),
// first through simple noise rules, then judged by the same Workers AI model the server uses: does this tell an investor
// something new about the company? Prints headline, kept/dropped and a short reason. Needs CLOUDFLARE_API_TOKEN + ACCOUNT_ID.
import { readFileSync } from 'node:fs';
const src = readFileSync('server/worker.js', 'utf8');
const feedsOf = g => { const m = src.match(new RegExp('\\n  ' + g + ': \\[([\\s\\S]*?)\\]\\],?\\n')); return m ? [...m[1].matchAll(/'(https?:[^']+)'/g)].map(x => x[1]) : []; };
const FEEDS = [...feedsOf('Markets'), ...feedsOf('MarketsMore'), 'https://www.businesstoday.in/rss/markets', 'https://www.businesstoday.in/rssfeeds/?id=225346', 'https://www.thehindu.com/business/feeder/default.rss',
  'https://economictimes.indiatimes.com/news/company/rssfeeds/2143429.cms', 'https://www.livemint.com/rss/companies', 'https://www.business-standard.com/rss/companies-101.rss'];
const N50 = { 'Reliance': /\bReliance Industries|\bRIL\b|Reliance Jio|Reliance Retail/i, 'HDFC Bank': /HDFC Bank/i, 'ICICI Bank': /ICICI Bank/i, 'Infosys': /Infosys/i, 'TCS': /\bTCS\b|Tata Consultancy/i,
  'SBI': /\bSBI\b(?! Life| Card| Funds)|State Bank of India/i, 'Bharti Airtel': /Airtel/i, 'ITC': /\bITC\b/, 'L&T': /\bL&T\b|Larsen/i, 'HUL': /\bHUL\b|Hindustan Unilever/i, 'Axis Bank': /Axis Bank/i,
  'Kotak Bank': /Kotak Mahindra Bank|Kotak Bank/i, 'Bajaj Finance': /Bajaj Finance/i, 'Maruti': /Maruti/i, 'M&M': /\bM&M\b|Mahindra & Mahindra/i, 'Sun Pharma': /Sun Pharma/i, 'Tata Motors': /Tata Motors/i,
  'NTPC': /\bNTPC\b/, 'Power Grid': /Power Grid/i, 'Titan': /\bTitan\b/i, 'UltraTech': /UltraTech/i, 'Asian Paints': /Asian Paints/i, 'Wipro': /Wipro/i, 'HCLTech': /HCL ?Tech/i, 'Tech Mahindra': /Tech Mahindra/i,
  'Adani Ports': /Adani Ports/i, 'Adani Enterprises': /Adani Enterprises/i, 'ONGC': /\bONGC\b/, 'Coal India': /Coal India/i, 'JSW Steel': /JSW Steel/i, 'Tata Steel': /Tata Steel/i, 'Hindalco': /Hindalco/i,
  'Nestle India': /Nestle India/i, 'Cipla': /Cipla/i, 'Dr Reddy\'s': /Dr\.? Reddy/i, 'Eicher': /Eicher|Royal Enfield/i, 'Hero MotoCorp': /Hero MotoCorp/i, 'Bajaj Auto': /Bajaj Auto/i, 'Grasim': /Grasim/i,
  'IndusInd Bank': /IndusInd/i, 'BEL': /\bBEL\b|Bharat Electronics/i, 'Trent': /\bTrent\b/, 'Eternal (Zomato)': /Eternal|Zomato|Blinkit/i, 'Shriram Finance': /Shriram Finance/i, 'Apollo Hospitals': /Apollo Hospitals/i,
  'HDFC Life': /HDFC Life/i, 'SBI Life': /SBI Life/i, 'Tata Consumer': /Tata Consumer/i, 'Jio Financial': /Jio Financial/i, 'BPCL': /\bBPCL\b/ };
// the noise rules (step 1)
const RULE = [[/stocks? to (buy|watch|sell)|top (\d+ )?(picks|stocks)|buy or sell|technical picks|trading ideas|stock recommendations/i, 'tip list'], [/top (gainers|losers)|buzzing stocks|stocks in news|stocks in focus/i, 'list of movers'],
  [/share price today|live updates?|live:|LIVE\b|stock market today|sensex today|nifty today|market highlights/i, 'live blog / market wrap'], [/target price|should you buy|is it a buy|multibagger|penny stock/i, 'tip / target']];
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; DeskTicker relevance test)' };
const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;|&#8217;/g, "'").replace(/&quot;/g, '"').replace(/&#8216;|&#8220;|&#8221;/g, '"').replace(/\s+/g, ' ').trim();
const items = [], seen = new Set();
for (const u of FEEDS) {
  try { const x = await (await fetch(u, { headers: UA, signal: AbortSignal.timeout(15000) })).text();
    for (const m of x.matchAll(/<item[\s>][\s\S]*?<\/item>/g)) { const it = m[0], t = dec((it.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || ''), d = dec((it.match(/<description[^>]*>([\s\S]*?)<\/description>/) || [])[1] || '').slice(0, 260);
      const at = Date.parse(dec((it.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/) || [])[1] || '')); if (!t || (at && Date.now() - at > 36 * 3600e3)) continue;
      const k = t.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 60); if (seen.has(k)) continue; seen.add(k);
      const co = Object.entries(N50).filter(([, re]) => re.test(t)).map(([n]) => n); if (co.length) items.push({ t, d, co }); } } catch {}
}
console.log(`${items.length} headlines in the last 36 h name a Nifty 50 company\n`);
const pick = items.slice(0, 45), toAI = [];
for (const x of pick) { const r = RULE.find(([re]) => re.test(x.t)); if (r) x.v = ['DROP', r[1] + ' (rule)']; else if (x.co.length >= 4) x.v = ['DROP', 'names many companies (rule)']; else toAI.push(x); }
const ACC = process.env.CLOUDFLARE_ACCOUNT_ID, TOK = process.env.CLOUDFLARE_API_TOKEN;
async function ai(batch) {
  const list = batch.map((x, i) => `${i + 1}. [${x.co.join(', ')}] ${x.t}${x.d && x.d.toLowerCase() !== x.t.toLowerCase() ? ' — ' + x.d : ''}`).join('\n');
  const prompt = `You filter news for a long-term investor's stock ticker. For each headline, decide if it tells an investor something NEW and SPECIFIC about the named company: results or guidance, orders/contracts, deals or stake changes, management changes, regulatory or legal action, rating or broker changes with a reason, dividends/buybacks/splits, capacity/plant/product news, or sector/policy news that clearly and directly affects that company.\nDROP: price-move recaps without a company-specific reason, passing mentions inside market wraps, opinion/tips/'stocks to buy', generic sector commentary, quizzes, how-to or personal finance, and anything vague. When unsure, DROP.\nAnswer ONLY with lines "n|KEEP|reason" or "n|DROP|reason" where reason is 1–4 words (e.g. "quarterly results", "order win", "price recap", "passing mention").\n\n${list}`;
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACC}/ai/run/@cf/meta/llama-3.3-70b-instruct-fp8-fast`, { method: 'POST', headers: { Authorization: 'Bearer ' + TOK, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'system', content: 'You judge news relevance strictly and briefly.' }, { role: 'user', content: prompt }], max_tokens: 900, temperature: 0 }) });
  const j = await r.json(); if (!j.success) throw new Error(JSON.stringify(j.errors || j).slice(0, 200));
  for (const line of String(j.result.response).split('\n')) { const m = line.match(/^\s*(\d+)\s*\|\s*(KEEP|DROP)\s*\|\s*(.+)$/i); if (m && batch[m[1] - 1]) batch[m[1] - 1].v = [m[2].toUpperCase(), m[3].trim()]; }
}
try { for (let i = 0; i < toAI.length; i += 15) await ai(toAI.slice(i, i + 15)); } catch (e) { console.log('AI call failed: ' + e.message); }
const K = pick.filter(x => x.v?.[0] === 'KEEP'), D = pick.filter(x => x.v?.[0] === 'DROP'), U = pick.filter(x => !x.v);
console.log(`KEPT ${K.length}`); K.forEach(x => console.log(`  ✓ [${x.co.join(', ')}] ${x.t}  → ${x.v[1]}`));
console.log(`\nDROPPED ${D.length}`); D.forEach(x => console.log(`  ✗ [${x.co.join(', ')}] ${x.t}  → ${x.v[1]}`));
if (U.length) { console.log(`\nNO ANSWER ${U.length}`); U.forEach(x => console.log(`  ? [${x.co.join(', ')}] ${x.t}`)); }
