// Runs the server's own local-news code for a few places (no Cloudflare storage; AI translation not available here, so the
// free fallback translator is used). Prints counts, paper names and, for cities abroad, a short sample of headlines (public news).
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8').replace(/export default\s*\{/, 'const __default = {').replace(/const dbPut = /, 'let dbPut = ');
const fn = new Function('return (async () => {' + src + '\n; dbGet = async () => ({}); dbPut = async () => {}; return { localHere }; })()');
const { localHere } = await fn();
for (const [city, lat, lon, show] of [['Aligarh', 27.88, 78.08, 0], ['Munich', 48.14, 11.58, 4], ['Dubai', 25.2, 55.27, 8], ['London', 51.507, -0.128, 3], ['Abu Dhabi', 24.45, 54.38, 3], ['New York', 40.71, -74.0, 3], ['Bengaluru', 12.97, 77.59, 0]]) {
  const r = await localHere({}, lat, lon, city), it = r.items || [];
  const by = {}; it.forEach(x => { const p = (x.t.match(/ - ([^-]+)$/) || [])[1] || '?'; by[p] = (by[p] || 0) + 1; });
  console.log(city, '· country', r.cc || '-', '· minutes old', JSON.stringify(it.map(x => x.at ? Math.round((Date.now() - x.at) / 6e4) : null)), '· links ok', it.filter(x => /^https?:/.test(x.u) && !/bing\.com/.test(x.u)).length, '· items', it.length, '· by paper', JSON.stringify(by), '· still not English', it.filter(x => /[ऀ-ॿ]|[äöüß]/i.test(x.t)).length);
  it.slice(0, show).forEach(x => console.log('    ' + x.t.slice(0, 150)));
}
