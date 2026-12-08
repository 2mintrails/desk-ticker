// Tries candidate news feeds against the ones the server already reads. Prints only counts per feed
// (loads? how many items, how fresh, how many are new vs what we have, how many look like junk) — never headlines.
// Run by .github/workflows/feed-test.yml. Node 20+. Note: GitHub's computers, not Cloudflare's; a feed can still refuse the server.
import { readFileSync } from 'node:fs';
const src = readFileSync('server/worker.js', 'utf8');
const have = {};   // existing feeds, by group, read straight from worker.js
for (const g of ['Markets', 'MarketsMore', 'USMarkets', 'World']) {
  const m = src.match(new RegExp('\\n  ' + g + ': \\[([\\s\\S]*?)\\]\\],?\\n')); have[g] = m ? [...m[1].matchAll(/'(https?:[^']+)'/g)].map(x => x[1]) : [];
}
const NEW = {
  IN: [['BusinessLine companies', 'https://www.thehindubusinessline.com/companies/feeder/default.rss'], ['BusinessLine economy', 'https://www.thehindubusinessline.com/economy/feeder/default.rss'],
    ['BusinessLine stock markets', 'https://www.thehindubusinessline.com/markets/stock-markets/feeder/default.rss'], ['BusinessLine news', 'https://www.thehindubusinessline.com/news/feeder/default.rss'],
    ['Business Today', 'https://www.businesstoday.in/rssfeeds/?id=225346'], ['Business Today markets', 'https://www.businesstoday.in/rss/markets'],
    ['Zee Business', 'https://www.zeebiz.com/latest.xml/feed'], ['Zee Business markets', 'https://www.zeebiz.com/markets.xml'],
    ['The Hindu markets', 'https://www.thehindu.com/business/markets/feeder/default.rss'], ['The Hindu business', 'https://www.thehindu.com/business/feeder/default.rss'],
    ['Financial Express stocks', 'https://www.financialexpress.com/market/stock-market/feed/'], ['ET companies', 'https://economictimes.indiatimes.com/news/company/corporate-trends/rssfeeds/2143429.cms'],
    ['Moneycontrol results', 'https://www.moneycontrol.com/rss/results.xml'], ['Moneycontrol latest', 'https://www.moneycontrol.com/rss/latestnews.xml'],
    ['BSE announcements', 'https://www.bseindia.com/data/xml/announcements.xml'], ['BSE announcements (beta)', 'https://beta.bseindia.com/data/xml/announcements.xml'],
    ['BSE results', 'https://www.bseindia.com/Data/XML/FinancialResultsFeed.aspx'], ['BSE board meetings', 'https://beta.bseindia.com/Data/XML/BoardMeetingsFeed.xml'],
    ['Outlook Business', 'https://www.outlookbusiness.com/feeds/markets'], ['Trade Brains', 'https://tradebrains.in/features/feed/']],
  US: [['WSJ Markets', 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain'], ['WSJ Business', 'https://feeds.content.dowjones.io/public/rss/WSJcomUSBusiness'],
    ['Barron\'s', 'https://www.barrons.com/xml/rss/3_7510.xml'], ['Business Insider markets', 'https://markets.businessinsider.com/rss/news'],
    ['Fortune finance', 'https://fortune.com/section/finance/feed/'], ['Kiplinger', 'https://www.kiplinger.com/feeds/all'],
    ['CNBC earnings', 'https://www.cnbc.com/id/15839135/device/rss/rss.html'], ['Yahoo ticker feed (AAPL test)', 'https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL&region=US&lang=en-US'],
    ['SEC latest 8-K', 'https://www.sec.gov/cgi-bin/browse-edgar?action=getcurrent&type=8-K&count=40&output=atom']],
  World: [['BBC business', 'https://feeds.bbci.co.uk/news/business/rss.xml'], ['Guardian business', 'https://www.theguardian.com/business/rss'],
    ['Al Jazeera', 'https://www.aljazeera.com/xml/rss/all.xml'], ['CNBC world economy', 'https://www.cnbc.com/id/100727362/device/rss/rss.html'],
    ['NYT business', 'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml'], ['NYT world', 'https://rss.nytimes.com/services/xml/rss/nyt/World.xml'],
    ['AP top news (via apnews)', 'https://apnews.com/index.rss'], ['Economist finance', 'https://www.economist.com/finance-and-economics/rss.xml']]
};
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; DeskTicker feed check; +https://2mintrails.github.io/desk-ticker/)', 'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' };
const dec = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
async function read(u) {
  const t0 = Date.now();
  try {
    const r = await fetch(u, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(15000) });
    if (!r.ok) return { err: 'HTTP ' + r.status };
    const x = await r.text(), items = [...x.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)].map(m => m[0]);
    if (!items.length) return { err: 'no items (' + (x.slice(0, 15).replace(/\s/g, '') || 'empty') + '…)' };
    return { ms: Date.now() - t0, items: items.map(it => {
      const t = dec((it.match(/<title[^>]*>([\s\S]*?)<\/title>/) || [])[1] || ''), d = (it.match(/<(pubDate|updated|published|dc:date)[^>]*>([\s\S]*?)<\/\1>/) || [])[2];
      return { t, at: d ? Date.parse(dec(d)) : NaN }; }) };
  } catch (e) { return { err: String(e.name === 'TimeoutError' ? 'timeout' : e.message).slice(0, 40) }; }
}
const words = t => new Set(t.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(' ').filter(w => w.length > 3));
const same = (a, b) => { let n = 0; a.forEach(w => b.has(w) && n++); return n / Math.max(1, Math.min(a.size, b.size)) >= 0.6; };
const JUNK = /stocks? to (buy|watch|sell)|top (gainers|losers)|buzzing|multibagger|share price today|live updates?|live:|target price|should you buy|is it a buy|penny stock|\bquiz\b|horoscope|photos?:|in pics|watch:|video:/i;
const groupOf = { IN: ['Markets', 'MarketsMore'], US: ['USMarkets'], World: ['World'] };
const now = Date.now();
for (const [g, list] of Object.entries(NEW)) {
  const base = []; for (const u of groupOf[g].flatMap(k => have[k])) { const r = await read(u); if (r.items) base.push(...r.items.map(i => words(i.t))); }
  console.log(`\n== ${g} · existing ${groupOf[g].flatMap(k => have[k]).length} feeds, ${base.length} headlines to compare against`);
  for (const [name, u] of list) {
    const r = await read(u);
    if (r.err) { console.log(`  ✗ ${name}: ${r.err}`); continue; }
    const it = r.items, day = it.filter(i => !isNaN(i.at) && now - i.at < 864e5), newest = Math.min(...it.filter(i => !isNaN(i.at)).map(i => now - i.at));
    const fresh = it.filter(i => !base.some(b => same(words(i.t), b))), junk = it.filter(i => JUNK.test(i.t));
    console.log(`  ✓ ${name}: ${it.length} items · ${day.length} in 24 h · newest ${isFinite(newest) ? (newest / 36e5).toFixed(1) + ' h' : '?'} ago · new to us ${fresh.length}/${it.length} · junk-looking ${junk.length} · ${r.ms} ms`);
  }
}
