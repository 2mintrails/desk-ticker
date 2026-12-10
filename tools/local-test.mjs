// Runs the server's own local-news code (without the AI translation) for a city outside Bengaluru. Prints numbers and paper names only.
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../server/worker.js', import.meta.url), 'utf8').replace(/export default\s*\{/, 'const __default = {');
const fn = new Function('return (async () => {' + src + '\n; return { localPlan, localNews }; })()');
const { localPlan, localNews } = await fn();
const [lat, lon, city] = [27.88, 78.08, process.argv[2] || 'Aligarh'];
const plan = localPlan(lat, lon, city), r = await localNews(plan, null);
const by = {}; r.top.forEach(x => { const p = (x.text.match(/ - ([^-]+)$/) || [])[1] || '?'; by[p] = (by[p] || 0) + 1; });
console.log('items', r.top.length, '· by paper', JSON.stringify(by), '· Hindi', r.top.filter(x => /[ऀ-ॿ]/.test(x.text)).length);
console.log('note:', r.note.replace(/name \w+/, 'name the city'));
