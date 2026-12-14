"""Windows BOOT-01. python scripts/boot-observe.py CLIENT RESOURCES NEW_OUT [REPEATS]
Track only benchmark descendants. Process counters are sampled logical I/O, not disk bus bytes.
"""
import json, os, sys, subprocess, time, shutil
from pathlib import Path
import psutil

def observe(command, env, log):
    samples, known, misses = {}, {}, 0
    start = time.time()
    with log.open('x', encoding='utf8') as output:
        child = subprocess.Popen(command,stdout=output,stderr=subprocess.STDOUT,env=env,
            creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
        root = psutil.Process(child.pid)
        while child.poll() is None:
            try:
                procs=[root]+root.children(recursive=True)
            except (psutil.Error, OSError):
                misses+=1
                time.sleep(.2)
                continue
            for p in procs:
                try:
                    with p.oneshot():
                        key=(p.pid,p.create_time())
                        if key not in known:
                            args = p.cmdline()
                            names = [Path(a).stem for a in args if a.endswith('.7z')]
                            role = (names[0] if names and names[0] in ('python','node','presets','mobilecoder-plugin-seed')
                                    else 'worker' if any(a.endswith('extract-archives-worker.mjs') for a in args)
                                    else 'driver')
                            known[key] = (p.name(),role)
                        exe,role=known[key]
                        io, cpu = p.io_counters(), p.cpu_times()
                        row=dict(tsMs=round(time.time()*1000,1),pid=p.pid,createdMs=round(key[1]*1000,1),exe=exe,role=role,
                            rss=p.memory_info().rss,cpuMs=round(1000*(cpu.user+cpu.system),2),
                            readBytes=io.read_bytes,writeBytes=io.write_bytes,reads=io.read_count,writes=io.write_count)
                        samples.setdefault(key,[]).append(row)
                except (psutil.Error,OSError):
                    misses+=1
            time.sleep(.19)
    ticks=sorted((r for a in samples.values() for r in a),key=lambda r:r['tsMs'])
    with log.with_suffix('.ndjson').open('x',encoding='utf-8') as f:
        for row in ticks: print(json.dumps(row,separators=(',',':')),file=f)
    return dict(start=start,exit=child.returncode,samplingMisses=misses,last=[a[-1] for a in samples.values()])

def main():
    client,resources,out=(Path(a).resolve() for a in sys.argv[1:4])
    repeat=int(sys.argv[4]) if len(sys.argv)>4 else 3
    if not 1<=repeat<=10:raise ValueError('repeats')
    out.mkdir(exist_ok=False)
    cmd=[shutil.which('node'),str(Path(__file__).with_name('startup-extract-perf.mjs')),str(client),str(resources)]
    schedule=[[3,1,4,2],[2,4,1,3],[4,3,2,1]]
    runs=[]
    for round_index in range(repeat):
        for level in schedule[round_index%len(schedule)]:
            name=f'r{round_index+1}-c{level}'
            env=dict(os.environ,MOBILEWORK_COMPONENT_EXTRACT_CONCURRENCY=str(level),MOBILEWORK_COMPONENT_EXTRACTION_PARALLEL='1')
            trace=observe(cmd+[str(out/name),'1'],env,out/(name+'.log'))
            if trace['exit']!=0:raise RuntimeError(name+' failed; see '+name+'.log')
            result=json.loads((out/name/'results.json').read_text(encoding='utf8'))
            pair=result['pairs'][0]
            plan=next((t for t in pair['cold']['tasks'] if t['event']=='extract-plan'),None)
            if not pair['cold']['ok'] or not pair['warm']['ok'] or (level==1 and plan) or (level>1 and (plan or {}).get('concurrency')!=level):
                raise ValueError('unexpected worker mode or extraction outcome')
            row=dict(name=name,concurrency=level,cold=pair['cold']['readyMs'],warm=pair['warm']['readyMs'],process=trace)
            runs.append(row)
            (out/'matrix.json').write_text(json.dumps(runs,indent=2),encoding='utf8')
            print(name,row['cold'],row['warm'],[(p['role'],p['cpuMs']) for p in trace['last'] if p['exe'].lower()=='7zr.exe'],flush=True)

if __name__=='__main__':main()

