// Does Apple's own networking (as on the iPhone) reach IMD's server, whose certificate chain is incomplete? Public data only.
import { webkit } from 'playwright';
const b = await webkit.launch(), c = await b.newContext({ viewport: { width: 859, height: 396 }, timezoneId: 'Asia/Kolkata' }), p = await c.newPage(); const log = []; p.on('console', m => /imd|satellite/i.test(m.text()) && log.push(m.text().slice(0, 160)));
await p.goto('https://2mintrails.github.io/desk-ticker/manifest.json').catch(() => {});
for (const [n, u] of [['IMD', 'https://wis2box.imd.gov.in/oapi/collections/urn:wmo:md:in-imd:surface-based-observations.synop/items?wigos_station_identifier=0-20000-0-42262&sortby=-reportTime&limit=40&f=json'], ['satellite', 'https://satellite-api.open-meteo.com/v1/archive?latitude=27.88&longitude=78.08&start_date=' + new Date().toISOString().slice(0, 10) + '&end_date=' + new Date().toISOString().slice(0, 10) + '&hourly=shortwave_radiation_instant,terrestrial_radiation_instant&models=eumetsat_lsa_saf_iodc&timezone=GMT']])
  console.log(n, 'from', new URL(p.url()).origin, await p.evaluate(async u => { const t = Date.now(); try { const r = await fetch(u), x = await r.text(); return r.status + ' · ' + x.length + ' characters · ' + (Date.now() - t) + ' ms'; } catch (e) { return 'FAILED ' + e; } }, u));
await p.goto('http://localhost:8080/index.html'); await p.waitForTimeout(4000);
for (const [n, la, lo] of [['Aligarh', 27.88, 78.08], ['Agra', 27.18, 78.02], ['Jaipur', 26.92, 75.79], ['Mumbai', 19.08, 72.88], ['Kolkata', 22.57, 88.36], ['Shimla', 31.1, 77.17], ['London', 51.5, -0.12]]) {
  await p.evaluate(([la, lo, n]) => setPlace(la, lo, n, n), [la, lo, n]); await p.waitForTimeout(9000);
  console.log(n, '→', await p.evaluate(() => WX2 && Math.round(WX2.t) + '° ' + WX2.desc + ' | ' + WX2.src + ' | satellite ' + (skySat && skySat.lat === LAT ? skySat.k.toFixed(2) + ' at ' + skySat.at.toISOString().slice(11, 16) + 'Z' : 'none') + ' | IMD ' + (skyImd && skyImd.lat === LAT ? skyImd.name + ' ' + skyImd.at.toISOString().slice(11, 16) + 'Z' : 'none')));
}
console.log('notes', [...new Set(log)].slice(0, 8)); await b.close();
