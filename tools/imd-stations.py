# Lists the IMD stations that sent cloud cover in the last 10 days (for the list inside index.html). Public data only.
import sys; src=open('tools/sky-test.py').read().split("T0=time.time()")[0]; exec(src); sys.stdout.reconfigure(line_buffering=True); imd_chain()
j=get(IMD+'stations/items?f=json&limit=1000'); nm={}
for f in j['features']:
    p=f['properties']; g=(f.get('geometry') or {}).get('coordinates') or [None,None]
    nm[p.get('wigos_station_identifier') or f['id']]=(p.get('name'),g[1],g[0])
n=defaultdict(int)
for d in range(1,11):
    for h in (3,12):
        t=(NOW-D.timedelta(days=d)).strftime('%Y-%m-%d')+f'T{h:02d}:00:00Z'
        try:
            for f in get(OBS+f'?name=cloud_cover_total&reportTime={t}&limit=500&f=json')['features']:
                q=f['properties']
                if q.get('reportTime')==t and q.get('value') is not None: n[q['wigos_station_identifier']]+=1
        except Exception as e: print('miss',t,repr(e)[:80])
L=sorted((i,)+nm[i]+(c,) for i,c in n.items() if i in nm and nm[i][1] is not None and c>=6)
print('reporting',len(n),'kept',len(L))
for i in range(0,len(L),6): print('ROW',json.dumps([[a[0],a[1],round(a[2],2),round(a[3],2),a[4]] for a in L[i:i+6]],separators=(',',':')))
s=get(OBS+'?wigos_station_identifier=0-20000-0-42262&sortby=-reportTime&limit=40&f=json')
for f in s['features']: q=f['properties']; print('OBS',q['reportTime'],q['name'],q.get('value'),q.get('units'),(q.get('description') or '')[:90])
s=get(OBS+'?wigos_station_identifier=0-20000-0-43295&sortby=-reportTime&limit=60&f=json'); print('NAMES',sorted({f['properties']['name'] for f in s['features']}))
w=defaultdict(int)
for d in range(1,8):
    for h in (3,6,9,12):
        t=(NOW-D.timedelta(days=d)).strftime('%Y-%m-%d')+f'T{h:02d}:00:00Z'
        try:
            for f in get(OBS+f'?name=present_weather&reportTime={t}&limit=500&f=json')['features']: w[(f['properties'].get('value'),f['properties'].get('description'))]+=1
        except Exception: pass
for k,v in sorted(w.items(),key=lambda x:-x[1])[:45]: print('WX',v,k)
