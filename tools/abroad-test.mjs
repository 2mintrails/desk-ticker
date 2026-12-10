// Prototype: local news for a city outside India from Google News in that country's edition and language. Prints a sample (public news only).
const ED = { DE: 'de', AT: 'de', CH: 'de', FR: 'fr', ES: 'es', IT: 'it', NL: 'nl', PT: 'pt', JP: 'ja', US: 'en', GB: 'en', AE: 'en', SG: 'en', AU: 'en', CA: 'en', IE: 'en', NZ: 'en' };
const dec = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
for (const [city, lat, lon] of [['Munich', 48.14, 11.58], ['Dubai', 25.2, 55.27], ['London', 51.51, -0.13]]) {
  const g = await (await fetch('https://geocoding-api.open-meteo.com/v1/search?count=5&language=en&name=' + encodeURIComponent(city))).json();
  const best = (g.results || []).sort((a, b) => Math.hypot(a.latitude - lat, a.longitude - lon) - Math.hypot(b.latitude - lat, b.longitude - lon))[0];
  const cc = best.country_code, lang = ED[cc] || 'en';
  const loc = await (await fetch('https://geocoding-api.open-meteo.com/v1/search?count=5&language=' + lang + '&name=' + encodeURIComponent(city))).json();
  const lname = ((loc.results || []).find(r => r.id === best.id) || best).name;
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(lname + ' when:1d') + '&hl=' + lang + '&gl=' + cc + '&ceid=' + cc + ':' + lang;
  const x = await (await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text();
  const it = (x.match(/<item>[\s\S]*?<\/item>/g) || []).map(i => ({ t: dec((i.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || ''), d: Date.parse((i.match(/<pubDate>(.*?)<\/pubDate>/) || [])[1]) || 0 })).sort((a, b) => b.d - a.d);
  console.log(`== ${city}: ${cc} · ${lang} · searched "${lname}" · items ${it.length} · newest ${it.length ? Math.round((Date.now() - it[0].d) / 60000) : '-'} min · last 6 h ${it.filter(i => Date.now() - i.d < 6 * 3600e3).length}`);
  it.slice(0, 6).forEach(i => console.log('   ' + Math.round((Date.now() - i.d) / 60000) + ' min · ' + i.t.slice(0, 140)));
}
