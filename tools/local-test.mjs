// Runs the server's own local-news code for a few places (no Cloudflare storage; AI translation not available here, so the
// free fallback translator is used). Prints counts, paper names and, for cities abroad, a short sample of headlines (public news).
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8').replace(/export default\s*\{/, 'const __default = {').replace(/const dbPut = /, 'let dbPut = ');
const fn = new Function('return (async () => {' + src + '\n; dbGet = async () => ({}); dbPut = async () => {}; return { localHere }; })()');
const { localHere } = await fn();
for (const [city, lat, lon, show] of [['Aligarh', 27.88, 78.08, 0], ['Munich', 48.14, 11.58, 4], ['Dubai', 25.2, 55.27, 3], ['Bengaluru', 12.97, 77.59, 0]]) {
  const r = await localHere({}, lat, lon, city), it = r.items || [];
  const by = {}; it.forEach(x => { const p = (x.t.match(/ - ([^-]+)$/) || [])[1] || '?'; by[p] = (by[p] || 0) + 1; });
  console.log(city, '· items', it.length, '· by paper', JSON.stringify(by), '· still not English', it.filter(x => /[ऀ-ॿ]|[äöüß]/i.test(x.t)).length);
  it.slice(0, show).forEach(x => console.log('    ' + x.t.slice(0, 150)));
}
// sources that could stand in when Google News refuses the server: status, stories, newest, papers. Counts only
const UA2 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
for (const [n, u] of [['Google', 'https://news.google.com/rss/search?q=Dubai%20when:1d&hl=en&gl=AE&ceid=AE:en'],
  ['Bing Dubai', 'https://www.bing.com/news/search?q=Dubai&format=rss&setlang=en&cc=AE&qft=interval%3d%227%22'], ['Bing London', 'https://www.bing.com/news/search?q=London&format=rss&setlang=en&cc=GB&qft=interval%3d%227%22'], ['Bing München', 'https://www.bing.com/news/search?q=M%C3%BCnchen&format=rss&setlang=de&cc=DE&qft=interval%3d%227%22'],
  ['Gulf News', 'https://gulfnews.com/feed'], ['Gulf News UAE', 'https://gulfnews.com/stories.rss?collection=uae'], ['Khaleej Times', 'https://www.khaleejtimes.com/stories.rss'], ['Khaleej Times UAE', 'https://www.khaleejtimes.com/api/v1/collections/uae.rss'],
  ['The National', 'https://www.thenationalnews.com/arc/outboundfeeds/rss/?outputType=xml'], ['The National UAE', 'https://www.thenationalnews.com/arc/outboundfeeds/rss/category/news/uae/?outputType=xml'], ['Arabian Business', 'https://www.arabianbusiness.com/feed'],
  ['BBC London', 'https://feeds.bbci.co.uk/news/england/london/rss.xml']]) {
  try { const r = await fetch(u, { headers: { 'User-Agent': UA2 }, signal: AbortSignal.timeout(20000) }), x = await r.text(), D = [...x.matchAll(/<pubDate>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/pubDate>/g)].map(m => Date.parse(m[1])).filter(Boolean), T = [...x.matchAll(/<item[\s>][\s\S]*?<title>([\s\S]*?)<\/title>/g)].map(m => m[1]);
    console.log('SRC', n, 'HTTP', r.status, 'stories', T.length, 'name Dubai/UAE', T.filter(t => /dubai|uae|emirat|sharjah/i.test(t)).length, 'in 24 h', D.filter(d => Date.now() - d < 864e5).length, 'newest', D.length ? Math.round((Date.now() - Math.max(...D)) / 6e4) + ' min' : '-', 'papers', [...new Set([...x.matchAll(/<(?:News:Source|source[^>]*)>(.*?)<\//gi)].map(m => m[1]))].slice(0, 6).join('; ')); }
  catch (e) { console.log('SRC', n, 'failed', String(e.message || e).slice(0, 80)); }
}

// are Bing's times right? The same story in the paper's own feed, and Hindi news for a small Indian city
{ const items = async u => { const x = await (await fetch(u, { headers: { 'User-Agent': UA2 }, signal: AbortSignal.timeout(20000) })).text(); return [...x.matchAll(/<item[\s>][\s\S]*?<\/item>/g)].map(m => ({ t: ((m[0].match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').toLowerCase().replace(/&[#a-z0-9]+;/g, '').replace(/[^a-z0-9]/g, '').slice(0, 45), d: Date.parse(((m[0].match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '')), raw: m[0] })); };
  const B = [], P = []; for (const q of ['Dubai', 'UAE', 'Dubai police', 'Dubai Khaleej Times', 'Gulf News Dubai', 'The National UAE', 'London', 'London BBC']) try { B.push(...await items('https://www.bing.com/news/search?q=' + encodeURIComponent(q) + '&format=rss&setlang=en&cc=' + (/London/.test(q) ? 'GB' : 'AE') + '&qft=interval%3d%227%22')); } catch (e) {}
  for (const u of ['https://gulfnews.com/feed', 'https://www.khaleejtimes.com/api/v1/collections/uae.rss', 'https://www.khaleejtimes.com/stories.rss', 'https://www.thenationalnews.com/arc/outboundfeeds/rss/?outputType=xml', 'https://www.arabianbusiness.com/feed', 'https://feeds.bbci.co.uk/news/england/london/rss.xml', 'https://www.standard.co.uk/rss']) try { P.push(...await items(u)); } catch (e) {}
  const m = B.flatMap(b => P.filter(p => p.t && p.t === b.t && p.d && b.d).map(p => Math.round((p.d - b.d) / 6e4))); console.log('SRC Bing minutes behind the paper, same story:', m.length, 'pairs', m.sort((a, b) => a - b).join(' '));
  console.log('SRC Bing sample shape', (B[0] ? B[0].raw.replace(/<description>[\s\S]*?<\/description>/, '').replace(/<title>[\s\S]*?<\/title>/, '') : '-').slice(0, 420));
  for (const [q, l] of [['Aligarh', 'hi'], ['अलीगढ़', 'hi'], ['Aligarh', 'en']]) try { const I = await items('https://www.bing.com/news/search?q=' + encodeURIComponent(q) + '&format=rss&setlang=' + l + '&cc=IN&qft=interval%3d%227%22'); console.log('SRC Bing', q, l, I.length, 'stories'); } catch (e) { console.log('SRC Bing', q, l, 'failed'); } }
