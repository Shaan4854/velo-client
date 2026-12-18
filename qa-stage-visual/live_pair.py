from pathlib import Path
import hashlib,json,os,re,secrets,shutil,socket,struct,subprocess,sys,time,urllib.parse,urllib.request,uuid,base64,zlib,zipfile
root=Path(__file__).resolve().parent
version=sys.argv[1]
p=root/version
mc=json.loads((p/'meta.json').read_text())
fabric=json.loads((p/'fabric.json').read_text())
live='http://127.0.0.1:19061'
stamp=secrets.token_hex(3)
t=p/('pair-'+stamp);t.mkdir()
(p/'active-pair').write_text(str(t))
n=['VL'+('11' if version=='1.21.11' else '26')+c+stamp for c in 'AB']
ports={'1.21.11':(25585,120,121),'26.2':(25586,122,123)}
port,da,db=ports[version]
java=str(Path(os.environ['JAVA_HOME'])/'bin/java')
proxy=urllib.parse.urlsplit(os.environ.get('HTTPS_PROXY',''))
jproxy=[]
if proxy.hostname and proxy.port:
    jproxy=['-Dhttps.proxyHost='+proxy.hostname,'-Dhttps.proxyPort='+str(proxy.port),'-Dhttp.proxyHost='+proxy.hostname,'-Dhttp.proxyPort='+str(proxy.port),'-Dhttp.nonProxyHosts=localhost|127.*','-Djavax.net.ssl.trustStore=/etc/ssl/certs/java/cacerts']
def log(*msg): print(time.strftime('%H:%M:%SZ',time.gmtime()),*msg,flush=True)
def json_write(path,data):
    path.parent.mkdir(parents=True,exist_ok=True)
    tmp=path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data)); tmp.replace(path)
def make_png(path,col,accent):
    def ch(kind,dat):
        return struct.pack('>I',len(dat))+kind+dat+struct.pack('>I',zlib.crc32(kind+dat)&0xffffffff)
    data=[]
    for y in range(64):
        row=bytearray([0])
        for x in range(64):
            rgb=accent if ((x//3+2*y//3)%5==0 or (8<=x<16 and 8<=y<16 and y in (11,12))) else col
            a=255 if y<32 or (y>=48 and x<32) else 0
            if 32<=y<48 and x>=40:a=255
            row.extend([*rgb,a])
        data.append(bytes(row))
    path.write_bytes(b'\x89PNG\r\n\x1a\n'+ch(b'IHDR',struct.pack('>2I5B',64,64,8,6,0,0,0))+ch(b'IDAT',zlib.compress(b''.join(data)))+ch(b'IEND',b''))
def xstart(d):
    auth=t/f'display{d}.auth'
    with os.fdopen(os.open(auth,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'wb') as f:
        f.write(struct.pack('>H',65535))
        for x in (b'',str(d).encode(),b'MIT-MAGIC-COOKIE-1',secrets.token_bytes(16)): f.write(struct.pack('>H',len(x))+x)
    env={**os.environ,'DISPLAY':f'127.0.0.1:{d}','XAUTHORITY':str(auth),'LIBGL_ALWAYS_SOFTWARE':'1','GALLIUM_DRIVER':'llvmpipe','ALSOFT_DRIVERS':'null','LP_NUM_THREADS':'2'}
    out=t/f'display{d}.out'
    xv=subprocess.Popen(['/usr/bin/Xvfb',f':{d}','-screen','0','1280x720x24','-nolisten','tcp','-auth',str(auth),'-noreset'],stdout=out.open('wb'),stderr=subprocess.STDOUT,start_new_session=True)

    env['DISPLAY']=f':{d}'
    for tick in range(30):
        if xv.poll() is not None: raise RuntimeError(out.read_text()[-2500:])
        q=subprocess.run(['xwininfo','-root'],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        if q.returncode==0:
            return env
        time.sleep(.5)
    raise RuntimeError('Virtual display unavailable: '+q.stderr.decode())
def waitfor(check,limit,label):
    until=time.monotonic()+limit
    while time.monotonic()<until:
        if check(): return
        time.sleep(1)
    raise RuntimeError('Timed out: '+label)
def grab(q,label):
    g=q['game']
    def current():
        return set(g.parent.glob('**/screenshots/*.png'))
    before=current()
    subprocess.run([sys.executable,str(root/'press_f2.py')],env=q['env'],check=True,timeout=9)
    waitfor(lambda: bool(current()-before),20,'stock F2 screenshot '+label)
    img=max(current()-before,key=lambda f:f.stat().st_mtime)
    time.sleep(.4)
    dest=t/(label+'.png')
    shutil.copyfile(img,dest)
    log('stock F2 screenshot',dest.name,dest.stat().st_size)

def server():
    pdir=t/'server';pdir.mkdir()
    (pdir/'eula.txt').write_text('eula=true\n')
    (pdir/'server.properties').write_text('server-port='+str(port)+'\nserver-ip=127.0.0.1\nonline-mode=false\nenforce-secure-profile=false\nspawn-protection=0\nview-distance=4\nsimulation-distance=3\nlevel-type=minecraft:flat\ndifficulty=peaceful\ngamemode=creative\nallow-flight=true\nenable-status=true\nmotd=Private Velo test\n')
    global game_server
    game_server=subprocess.Popen([java,'-Xmx1G','-Xms256M','-jar',str(p/'server.jar'),'nogui'],cwd=pdir,stdin=subprocess.PIPE,stdout=(pdir/'server.log').open('wb'),stderr=subprocess.STDOUT,text=True,start_new_session=True)
    return pdir
def command(text):
    game_server.stdin.write(text+'\n'); game_server.stdin.flush()
def game(name,env,side):
    gid=hashlib.md5(('OfflinePlayer:'+name).encode()).digest()
    id=uuid.UUID(bytes=gid,version=3).hex
    h=t/name
    g=h/'game';f=h/'velo';(g/'mods').mkdir(parents=True)
    for x in ('velo.jar','fabric-api.jar','qa-probe.jar'):
        (g/'mods'/x).symlink_to(p/x)
    (g/'options.txt').write_text('version:4671\nrenderDistance:4\nsimulationDistance:5\nmaxFps:18\nuseVbo:true\nguiScale:2\nfullscreen:false\nenableVsync:false\nshowSubtitles:false\nparticles:2\nentityShadows:false\nfirstRun:false\n')
    (g/'velo').mkdir()
    cfg=f/'config'/'accounts'/id; cfg.mkdir(parents=True)
    (f/'capes').mkdir()
    cache=f/'cache'/'cosmetics'; cache.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(root/'wildfire-public-catalog.json',cache/'catalog.json')
    bait=(root.parent/'server'/'cosmetics-seed'/'capes'/'wildfire.gif').read_bytes()
    with zipfile.ZipFile(f/'capes'/'wildfire-owned-test.velocape','w',zipfile.ZIP_DEFLATED) as z:
        z.writestr('meta.json',json.dumps({'id':'qa-wildfire-owned','name':'Wildfire','sourceItemId':'cape_wildfire','custom':False}))
        z.writestr('frames.gif',bait)
    local_req=urllib.request.Request(live+'/v1/__test/hook',method='POST',data=json.dumps({'op':'item','uuid':id,'item':'cape_wildfire'}).encode(),headers={'content-type':'application/json','x-admin-token':'isolated-loopback-only-qa-capes'})
    with urllib.request.urlopen(local_req,timeout=7) as fixture:
        assert json.load(fixture).get('inserted') is True
    (f/'skins').mkdir()
    ids=[uuid.uuid4().hex for _ in range(2)]
    colors= [((245,30,110),(255,230,25)),((252,144,20),(40,70,225))] if side=='A' else [((24,195,223),(252,45,242)),((99,238,53),(50,45,220))]
    for idskin,(co,ac) in zip(ids,colors):
        make_png(f/'skins'/(idskin+'.png'),co,ac)
    json_write(f/'skins'/'library.json',{'skins':[{'id':x,'name':f'{side} sample {i+1}','slim':False,'added':i+1} for i,x in enumerate(ids)]})
    json_write(f/'config'/'network.json',{'serverUrl':live})
    theenv={**env,'HOME':str(h),'XDG_CACHE_HOME':str(h/'cache'),'VELO_SERVER_URL':live}
    cp=(p/'classpath.txt').read_text().strip(); (h/'effective-endpoint.txt').write_text(live)
    jvm=[java,'-Xmx1050M','-Xms160M','-XX:ActiveProcessorCount=2','-Duser.home='+str(h),'-Djava.library.path='+str(p/'natives'),'-Dorg.lwjgl.librarypath='+str(p/'natives'),'-Dfabric.gameJarPath='+str(p/'client.jar'),'-Dfabric.addMods='+str(g/'mods'),'-Dvelo.home='+str(f),'-Dvelo.account='+id,'-Ddot.velo.testPort='+str(port),'-Ddot.velo.testGame='+str(g),'-Dvelo.parked=false','-Dvelo.offlineCosmetics=true','-Dvelo.serverUrl='+live,'-Dvelo.debugWings=false',*jproxy,'-cp',cp,fabric['mainClass']]
    args=['--username',name,'--version',version,'--gameDir',str(g),'--assetsDir',str(root/'assets'),'--assetIndex',mc['assetIndex']['id'],'--uuid',id,'--accessToken','0','--clientId','','--xuid','','--versionType','release','--width','1280','--height','720']
    out=h/'client.out'
    (g/'quickPlay').mkdir()
    (h/'.minecraft').mkdir(exist_ok=True)
    task=subprocess.Popen(jvm+args,env=theenv,cwd=g,stdout=out.open('wb'),stderr=subprocess.STDOUT,start_new_session=True)
    return {'name':name,'cfg':cfg,'ids':ids,'out':out,'game':g,'pid':task.pid,'env':env,'task':task}
def wear(q,i):
    json_write(q['cfg']/'offline-skin.json',{'skinId':None if i is None else q['ids'][i],'slim':False})
def gear(q,cat,enabled):
    key,field,value={'wings':('cosmetics-wings.json','wingsId','phoenix'),'shield':('cosmetics-shield.json','shieldId','lionheart'),'cloak':('cosmetics-cape.json','equippedCapeId','cape_wildfire')}[cat]
    json_write(q['cfg']/key,{field:value} if enabled else {})
def look_from(who,other,front=True):
    z=3.2 if front else -3.6
    angle=180 if front else 0
    command(f'tp {who} 0 81 0 0 0')
    command(f'tp {other} 0 81 {z} {angle} 8')
    time.sleep(2)
def capture(who,other,label,front=True):
    look_from(who['name'],other['name'],front)
    grab(other,label)
s=server(); envs=[xstart(da),xstart(db)]
a,b=[game(name,e,c) for name,e,c in zip(n,envs,'AB')]
(t/'pids.json').write_text(json.dumps({'A':a['pid'],'B':b['pid'],'server':game_server.pid}))
def bothjoined():
    for z in [a,b]:
        if z['task'].poll() is not None: raise RuntimeError(z['name']+' client exited: '+z['out'].read_text(errors='replace')[-5500:])
    if game_server.poll() is not None: raise RuntimeError((s/'server.log').read_text(errors='replace')[-3500:])
    m=(s/'server.log').read_text(errors='replace')
    return all(q['name']+' joined the game' in m for q in [a,b])
def ready():
    for q in [a,b]:
        if q['task'].poll() is not None: raise RuntimeError(q['out'].read_text(errors='replace')[-5000:])
        if 'Velo startup: game ready' not in q['out'].read_text(errors='replace'): return False
    return 'Done (' in (s/'server.log').read_text(errors='replace')
waitfor(ready,270,'both game launchers and loopback server are ready')
for q in [a,b]: (q['game']/'join-request').touch()
waitfor(bothjoined,70,'both real clients join via normal local server screen')
log('two private players joined',n,version,live)
command('time set noon');command('gamerule doDaylightCycle false');command('weather clear');command('forceload add -8 -8 8 8');command('fill -7 80 -7 7 80 7 minecraft:quartz_block');command('forceload add -8 -8 8 8');command('fill -7 80 -7 7 80 7 minecraft:quartz_block')
for q in [a,b]: command('gamemode creative '+q['name'])
for q in (a,b):
    command('item replace entity '+q['name']+' armor.chest with air')
    command('item replace entity '+q['name']+' weapon.offhand with air')
time.sleep(5)
capture(b,a,'A-sees-B-control',False); capture(a,b,'B-sees-A-control',False)
for q in (a,b):
    gear(q,'cloak',True)
    # This is the normal Locker file-based equip path; the library and store ownership are real fixture data.
def advertised():
    with urllib.request.urlopen(live+'/v1/online?since=-1',timeout=5) as res:
        data=json.load(res)
    return all(any(u.get('username')==q['name'] and u.get('capeId')=='cape_wildfire' for u in data.get('users',[])) for q in (a,b))
try:
    waitfor(advertised,35,'both authenticated players publish canonical owned Wildfire')
except Exception:
    for q in (a,b):
        print('\n'.join(x for x in q['out'].read_text(errors='replace').splitlines() if any(y in x for y in ('GATES cape','Velo cape publish','art still downloading','Unknown store cloak')))[-4200:],flush=True)
    raise
time.sleep(35)
for q in (a,b):
    f=q['game']/'velo'/'render-proof.log'
    if f.is_file():
        print('Cloak resolver evidence:',' | '.join(l for l in f.read_text(errors='replace').splitlines() if 'RENDER cloak' in l)[-1800:],flush=True)
capture(b,a,'A-sees-B-cloak',False); capture(a,b,'B-sees-A-cloak',False)
# One final side angle per observer, if their back view does not show the complete texture.
for q,o,l in ((b,a,'A-sees-B-cloak-side'),(a,b,'B-sees-A-cloak-side')):
    command(f'tp {q["name"]} 0 81 0 30 0')
    command(f'tp {o["name"]} 2.4 81 -3.1 38 8')
    time.sleep(2)
    grab(o,l)
# Have both clients photograph genuine outside profiles and the supported Classic style, not just one cloth angle.
def facing(target,observer,label,side):
    command(f'tp {target["name"]} 0 81 0 {180 if side=="back" else 270} 0')
    command(f'tp {observer["name"]} 0 81 3.4 180 8')
    time.sleep(2)
    grab(observer,label)
for q in (a,b):
    command('item replace entity '+q['name']+' weapon.offhand with minecraft:shield')
    (q['game']/'cloak-proof-style').write_text('Classic')
waitfor(lambda: all((q['game']/'cloak-proof-style.classic').is_file() for q in (a,b)),12,'normal Classic cloak setting')
time.sleep(10)
facing(b,a,'A-sees-B-cloak-classic-back','back')
facing(a,b,'B-sees-A-cloak-classic-back','back')
facing(b,a,'A-sees-B-cloak-classic-side','side')
facing(a,b,'B-sees-A-cloak-classic-side','side')
for q in (a,b):
    (q['game']/'cloak-proof-style').write_text('Cloth physics')
waitfor(lambda: all((q['game']/'cloak-proof-style.cloth').is_file() for q in (a,b)),12,'normal cloth style restored')
facing(b,a,'A-sees-B-cloak-cloth-reverse','back')
facing(a,b,'B-sees-A-cloak-cloth-reverse','back')
(t/'capture-complete').touch()
log('Wildfire publication and capture complete. No manual shutdown.')
