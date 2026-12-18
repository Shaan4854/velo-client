from pathlib import Path
import concurrent.futures, hashlib, json, os, platform, re, subprocess, sys, time, urllib.parse, uuid, zipfile
root=Path(__file__).resolve().parent
platform_linux='linux'
def download(url,path,h=None):
    path=Path(path); path.parent.mkdir(parents=True,exist_ok=True)
    if path.is_file() and path.stat().st_size and (not h or hashlib.sha1(path.read_bytes()).hexdigest()==h): return path
    tmp=path.with_name(path.name+'.'+str(os.getpid())+'.part')
    for _ in range(3):
        p=subprocess.run(['curl','-fsSL','--connect-timeout','12','--max-time','110',url,'-o',str(tmp)],capture_output=True)
        if p.returncode==0 and tmp.is_file() and (not h or hashlib.sha1(tmp.read_bytes()).hexdigest()==h): tmp.replace(path); return path
    raise IOError(f'Unable to download verified {url}')
def allowed(rules, features={}):
    if not rules: return True
    use=False
    for r in rules:
        o=r.get('os',{})
        if o.get('name','linux')!='linux' or o.get('arch') in ('x86','arm64','aarch64'): continue
        if o.get('version') and not re.search(o['version'],platform.release()): continue
        if any(features.get(k,False)!=v for k,v in r.get('features',{}).items()): continue
        use = (r['action']=='allow')
    return use
def coord(s):
    g,a,v,*classifier=s.split(':'); name=f'{a}-{v}'+('-'+classifier[0] if classifier else '')+'.jar'
    return (g,a), '/'.join([g.replace('.','/'),a,v,name])
def read(id):
    p=root/id
    return p,json.loads((p/'meta.json').read_text()),json.loads((p/'fabric.json').read_text())
def prepare(id):
    p,meta,fab=read(id); specs=[]; seen=set()
    for x in fab['libraries']:
        ga,rel=coord(x['name']); seen.add(ga)
        specs.append((x.get('url','https://maven.fabricmc.net/').rstrip('/')+'/'+rel,root/'mclibs'/rel,x.get('sha1'),False))
    for x in meta['libraries']:
        if not allowed(x.get('rules')): continue
        ga,rel=coord(x['name'])
        if ga in seen: continue
        ds=x.get('downloads',{}); a=ds.get('artifact')
        if a:
            if '-natives-' not in a['path'] or re.search(r'-natives-linux(?:\.jar|-(?:x86_64|64)\.jar)$',a['path']):
                native='-natives-linux' in a['path']
                specs.append((a['url'],root/'mclibs'/a['path'],a.get('sha1'),native))
        if (k:=x.get('natives',{}).get('linux')):
            a=ds.get('classifiers',{}).get(k.replace('${arch}','64'))
            if a: specs.append((a['url'],root/'mclibs'/a['path'],a.get('sha1'),True))
    with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
        jobs=[pool.submit(download,url,path,h) for url,path,h,n in specs]
        done=0
        for j in concurrent.futures.as_completed(jobs):
            j.result(); done+=1
            if done%20==0 or done==len(jobs): print(id,'libraries',done,'/',len(jobs),flush=True)
    nat=p/'natives';nat.mkdir(exist_ok=True)
    for _,path,_,n in specs:
        if n:
            with zipfile.ZipFile(path) as z:
                for m in z.namelist():
                    if m.endswith('.so'): (nat/Path(m).name).write_bytes(z.read(m))
    ix=meta['assetIndex']
    index=download(ix['url'],root/'assets'/'indexes'/(ix['id']+'.json'),ix['sha1'])
    # Game texture jars carry vanilla models; explicitly fetch external indexes, language and small UI feeds.
    assetobjs=json.loads(index.read_text())['objects']
    small=[o for key,o in assetobjs.items() if ('/textures/' in key or key.endswith(('/en_us.json','sounds.json','.mcmeta')) or '/font/' in key or '/regional_compliancies/' in key or '/atlases/' in key) and not key.endswith('.ogg')]
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
        jobs=[]
        for o in small:
            h=o['hash']; jobs.append(pool.submit(download,'https://resources.download.minecraft.net/'+h[:2]+'/'+h,root/'assets'/'objects'/h[:2]/h,h))
        for j in jobs: j.result()
    (p/'classpath.txt').write_text(':'.join(dict.fromkeys(str(s[1]) for s in specs if not s[3]))+':'+str(p/'client.jar'))
    print('READY',id,flush=True)
for v in sys.argv[1:]: prepare(v)

