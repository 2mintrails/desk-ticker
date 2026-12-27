import sys; sys.argv=['x']; src=open('tools/sky-test.py').read().split("T0=time.time()")[0]; exec(src); sys.stdout.reconfigure(line_buffering=True); imd_chain()
W='0-20000-0-42262'
def go(n,u,h=None):
    t=time.time()
    try:
        r=urllib.request.urlopen(urllib.request.Request(u,headers=h or {'User-Agent':'desk-ticker-sky-test'}),timeout=60,context=CTX); j=json.loads(r.read()); f=j.get('features',[])
        ids={x['properties'].get('wigos_station_identifier') for x in f}; ts=sorted({x['properties'].get('reportTime') for x in f})
        print(n,'| matched',j.get('numberMatched'),'| got',len(f),'stations',len(ids),list(ids)[:2],'| times',ts[:1],ts[-1:],'|',round(time.time()-t,1),'s')
    except Exception as e: print(n,'failed',repr(e)[:150])
A=f'?wigos_station_identifier={W}&name=cloud_cover_total&sortby=-reportTime&limit=60&f=json'
go('plain',OBS+A); go('with Origin',OBS+A,{'Origin':'https://2mintrails.github.io'}); go('browser agent',OBS+A,{'User-Agent':'Mozilla/5.0','Accept':'application/json'})
go('station only',OBS+f'?wigos_station_identifier={W}&sortby=-reportTime&limit=60&f=json'); go('name first',OBS+f'?name=cloud_cover_total&wigos_station_identifier={W}&sortby=-reportTime&limit=60&f=json')
go('no sort',OBS+f'?wigos_station_identifier={W}&name=cloud_cover_total&limit=200&f=json'); go('limit 100',OBS+A.replace('=60','=100')); go('offset',OBS+A+'&offset=0')
go('one time',OBS+'?name=cloud_cover_total&reportTime=2026-12-27T03:00:00Z&limit=500&f=json'); go('datetime range',OBS+f'?wigos_station_identifier={W}&name=cloud_cover_total&datetime=2026-12-20T00:00:00Z/2026-12-27T12:00:00Z&limit=200&f=json')
go('cql',OBS+'?'+urllib.parse.urlencode({'filter':f"wigos_station_identifier='{W}' AND name='cloud_cover_total'",'limit':200,'f':'json'}))
