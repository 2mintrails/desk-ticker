# Which source tells the sky best? Public weather data only: no keys, nothing personal. Changes nothing in the app.
import sys, json, math, time, urllib.request, urllib.parse, datetime as D
from collections import defaultdict
IMD='https://wis2box.imd.gov.in/oapi/collections/'; OBS=IMD+'urn:wmo:md:in-imd:surface-based-observations.synop/items'
CITY={'Aligarh':(27.88,78.08),'Agra':(27.18,78.02),'Lucknow':(26.85,80.95),'Jaipur':(26.92,75.79),'Bengaluru':(12.97,77.59),'Mumbai':(19.08,72.88)}
M=['ecmwf_ifs025','gfs_seamless','icon_seamless']; NOW=D.datetime.now(D.timezone.utc); NAME=['Clear','Mostly clear','Partly cloudy','Overcast']
import ssl, subprocess, re, tempfile, os
CTX=ssl.create_default_context()
def imd_chain():   # IMD's server leaves out its intermediate certificate: fetch it from the address in the certificate, and use it only if it checks out against the system's trusted roots
    sh=lambda c,i=b'': subprocess.run(c,input=i,capture_output=True,timeout=60).stdout
    leaf=sh(['openssl','s_client','-connect','wis2box.imd.gov.in:443','-servername','wis2box.imd.gov.in'])
    txt=sh(['openssl','x509','-noout','-text'],leaf).decode(); u=re.search(r'CA Issuers - URI:(\S+)',txt)
    print('certificate issuer:',sh(['openssl','x509','-noout','-issuer','-enddate'],leaf).decode().strip().replace('\n',' | '),'| missing part at',u and u.group(1))
    der=urllib.request.urlopen(u.group(1),timeout=30).read()
    pem=der if b'BEGIN CERT' in der else sh(['openssl','x509','-inform','DER'],der)
    f=tempfile.NamedTemporaryFile(delete=False,suffix='.pem'); f.write(pem); f.close()
    ok=subprocess.run(['openssl','verify',f.name],capture_output=True,text=True); print('checked against trusted roots:',(ok.stdout+ok.stderr).strip().split('/')[-1])
    if ok.returncode: raise SystemExit('certificate not trusted: stopping')
    CTX.load_verify_locations(f.name)
def get(u,hdr=False):
    for k in range(2):
        try:
            r=urllib.request.urlopen(urllib.request.Request(u,headers={'User-Agent':'desk-ticker-sky-test github.com/2mintrails/desk-ticker','Origin':'https://2mintrails.github.io'}),timeout=40,context=CTX)
            j=json.loads(r.read()); return (j,dict(r.headers)) if hdr else j
        except Exception as e:
            err=e; time.sleep(3)
    raise err
def km(a,b,c,d):
    r=math.pi/180; x=math.sin((c-a)*r/2)**2+math.cos(a*r)*math.cos(c*r)*math.sin((d-b)*r/2)**2; return 12742*math.asin(math.sqrt(x))
cat=lambda p: 0 if p<20 else 1 if p<50 else 2 if p<80 else 3
def vote(x):
    c=defaultdict(int)
    for v in x: c[v]+=1
    return sorted(c,key=lambda v:(-c[v],v))[0]
mid=lambda x: sorted(x)[len(x)//2]
ist=lambda t:(t+D.timedelta(hours=5.5)).strftime('%d %b %H:%M')
T0=time.time(); sys.stdout.reconfigure(line_buffering=True)
print('now',ist(NOW),'IST')
imd_chain()
j,h=get(IMD+'stations/items?f=json&limit=1000',True)
print('IMD server: CORS header =',{k:v for k,v in h.items() if k.lower()=='access-control-allow-origin'})
st=[]
for f in j['features']:
    try: x,y=f['geometry']['coordinates'][:2]; p=f['properties']; st.append((p.get('wigos_station_identifier') or f['id'],p.get('name'),y,x))
    except Exception: pass
print('stations listed',len(st))
tot=defaultdict(lambda:[0,0,0]); KS=defaultdict(list); CL=defaultdict(int); FA=defaultdict(lambda:[0]*7)
for c,(la,lo) in CITY.items():
    print('\n=====',c,'at',round(time.time()-T0),'s')
    near=sorted((km(la,lo,s[2],s[3]),s[1],s[0]) for s in st)[:3]
    print('nearest stations',[(round(a,1),n,i[-5:]) for a,n,i in near])
    try:
        t=get(f'https://api.open-meteo.com/v1/forecast?latitude={la}&longitude={lo}&hourly=weather_code,cloud_cover&models={",".join(M)}&past_hours=1&forecast_hours=3&timezone=GMT')['hourly']
        i=t['time'].index(NOW.strftime('%Y-%m-%dT%H:00')); w=[t['weather_code_'+m][i] for m in M]; cc=[t['cloud_cover_'+m][i] for m in M]
        mt=get(f'https://api.met.no/weatherapi/locationforecast/2.0/complete?lat={la}&lon={lo}')['properties']['timeseries'][0]['data']
        mc=mt['instant']['details'].get('cloud_area_fraction')
        print('NOW models code',w,'cloud %',cc,'| MET Norway cloud %',mc,(mt.get('next_1_hours') or {}).get('summary'),'| app shows code',vote([v for v in w if v is not None]),'| middle of four',NAME[mid([cat(x) for x in cc+[mc] if x is not None])])
    except Exception as e: print('NOW failed',repr(e)[:150])
    sat={}
    try:
        s0=(NOW-D.timedelta(days=90)).strftime('%Y-%m-%d'); q=get(f'https://satellite-api.open-meteo.com/v1/archive?latitude={la}&longitude={lo}&start_date={s0}&end_date={NOW:%Y-%m-%d}&hourly=shortwave_radiation_instant,terrestrial_radiation_instant&models=eumetsat_lsa_saf_iodc&timezone=GMT')['hourly']
        a=[x for x in q if x.startswith('shortwave')][0]; b=[x for x in q if x.startswith('terrestrial')][0]; got=[t for t,v in zip(q['time'],q[a]) if v is not None]
        for t,v,e in zip(q['time'],q[a],q[b]):
            if v is None or not e: continue
            z=e/1367                                   # height of the sun; clear-sky sunlight from Haurwitz's formula
            if z>0.2: sat[t]=v/(1098*z*math.exp(-0.057/z))
        print('SATELLITE hours',len(got),'of',len(q['time']),'newest',got[-1],'UTC (now',NOW.strftime('%H:%M')+')','| share of clear-sky sunlight:',[(t[5:16],round(v,2)) for t,v in list(sat.items())[-8:]])
    except Exception as e: print('SATELLITE failed',repr(e)[:200])
    if near[0][0]>25: print('no station within 25 km'); continue
    wid=near[0][2]
    try:
        ob={}; seen=wrong=0
        for n in range(0,900,300):   # ask in the same order as a plain link, page by page, and check every record's station ourselves
            o=get(OBS+f'?name=cloud_cover_total&wigos_station_identifier={wid}&sortby=-reportTime&limit=300&offset={n}&f=json')
            for f in o['features']:
                q=f['properties']; seen+=1
                if q.get('wigos_station_identifier')!=wid: wrong+=1; continue
                if q.get('value') is not None and q.get('name')=='cloud_cover_total': ob[q['reportTime'][:16]]=q['value']
            if n==0: print('IMD asked',wid,'matched',o.get('numberMatched'),'keys',sorted(o['features'][0]['properties'])[:12] if o['features'] else None)
            if len(o['features'])<300: break
        print('IMD records read',seen,'from another station (dropped)',wrong)
        s0=(NOW-D.timedelta(days=90)).strftime('%Y-%m-%dT%H:%M'); ob={t:v for t,v in ob.items() if t>=s0}
        hrs=defaultdict(int)
        for t in ob: hrs[t[11:13]]+=1
        print('IMD station',near[0][1],'reports in 90 days',len(ob),'by UTC hour',dict(sorted(hrs.items())),'newest',max(ob) if ob else None)
    except Exception as e: print('IMD failed',repr(e)[:200]); continue
    try:
        ms=get(IMD+'messages/items?'+urllib.parse.urlencode({'wigos_station_identifier':wid,'sortby':'-pubtime','limit':30,'f':'json'}))
        dl=[]
        for f in ms['features']:
            p=f['properties']; a=p.get('datetime') or p.get('data_id','')[-15:]; b=p.get('pubtime')
            try: A=D.datetime.fromisoformat(a.replace('Z','+00:00')); B=D.datetime.fromisoformat(b.replace('Z','+00:00')); dl.append(round((B-A).total_seconds()/60))
            except Exception: pass
        dl.sort(); print('IMD publishing delay, minutes: middle',dl[len(dl)//2] if dl else None,'range',dl[:1],dl[-1:],'of',len(dl))
    except Exception as e: print('delay failed',repr(e)[:200])
    try:
        a=(NOW-D.timedelta(days=90)).strftime('%Y-%m-%d')
        f=get(f'https://historical-forecast-api.open-meteo.com/v1/forecast?latitude={la}&longitude={lo}&start_date={a}&end_date={NOW:%Y-%m-%d}&hourly=weather_code,cloud_cover&models={",".join(M)}&timezone=GMT')['hourly']
        ix={t:i for i,t in enumerate(f['time'])}; R=defaultdict(lambda:[0,0,0]); fog=[0,0]; pairs=[]
        for t,v in ob.items():
            if t not in ix: continue
            i=ix[t]; w=[f['weather_code_'+m][i] for m in M]; cc=[f['cloud_cover_'+m][i] for m in M]
            if None in w or None in cc: continue
            if v>100: fog[0]+=1; fog[1]+=any(x in (45,48) for x in w); continue
            T=cat(v); old=vote(w); old=3 if old>3 else old
            P={'old vote':old,'middle of models':mid([cat(x) for x in cc]),'average cloud':cat(sum(cc)/3)}
            P.update({m:cat(x) for m,x in zip(M,cc)})
            for n,x in P.items():
                e=abs(x-T)
                for Z in (R[n],tot[n]): Z[0]+=1; Z[1]+=e<=1; Z[2]+=(T>=2 and x<=1) 
            if len(set(w))==3 and max(w)<=3:
                for n,x in (('  [all 3 differ] old',old),('  [all 3 differ] middle',P['middle of models']),('  [all 3 differ] average',P['average cloud'])):
                    e=abs(x-T); Z=tot[n]; Z[0]+=1; Z[1]+=e<=1; Z[2]+=(T>=2 and x<=1)
            if T==3: CL['overcast reports']+=1
            if T>=2: CL['cloudy reports']+=1
            t0=D.datetime.fromisoformat(t); avg=P['average cloud']
            for lag in (1,2):
                k=sat.get((t0-D.timedelta(hours=lag)).strftime('%Y-%m-%dT%H:%M'))
                if k is None: continue
                for cut in (.45,.55):
                    n=f'  [sat {lag}h old, <{cut}] '
                    for m,x in (('combined',3 if k<cut else avg),('average only',avg),('old vote',old)):
                        e=abs(x-T); Z=tot[n+m]; Z[0]+=1; Z[1]+=e<=1; Z[2]+=(T>=2 and x<=1)
                    F=FA[n]; F[0]+=T==3; F[1]+=(T==3 and k<cut); F[2]+=(T==3 and avg==3); F[3]+=(T==3 and old==3); F[4]+=T<=1; F[5]+=(T<=1 and k<cut); F[6]+=(T<=1 and avg==3)
            if t in sat:
                k=sat[t]; x=1 if k>=.8 else 2 if k>=.55 else 3; KS[T].append(k)
                for n,x in (('  [day] satellite',x),('  [day] old vote',old),('  [day] average cloud',P['average cloud']),('  [day] icon',cat(cc[2]))):
                    e=abs(x-T); Z=tot[n]; Z[0]+=1; Z[1]+=e<=1; Z[2]+=(T>=2 and x<=1)
        for n,z in R.items(): print(f'  {n:36s} reports {z[0]:3d} | right or one step off {100*z[1]/z[0]:3.0f}% | said clear when cloudy {z[2]}')
        print('  fog reports',fog[0],'any model had fog',fog[1]); pass
    except Exception as e: print('compare failed',repr(e)[:200])
print('\n===== ALL CITIES')
for n,z in tot.items(): print(f'  {n:36s} reports {z[0]:4d} | right or one step off {100*z[1]/z[0]:3.0f}% | said clear when cloudy {z[2]}')

print('\nsatellite: share of clear-sky sunlight for each IMD sky (low quarter, middle, high quarter, count)')
for c in range(4):
    v=sorted(KS[c]); print('  ',NAME[c],[round(v[int(len(v)*f)],2) for f in (.25,.5,.75)] if v else None,len(v))

print(dict(CL))
for n,f in FA.items(): print(n,'| truly overcast',f[0],'caught by satellite',f[1],'by average',f[2],'by old vote',f[3],'| truly clear',f[4],'wrongly overcast: satellite',f[5],'average',f[6])
