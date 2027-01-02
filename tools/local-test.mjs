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
