// Offline ETL decoder. Never export events belonging to unrelated processes.
using Microsoft.Diagnostics.Tracing;
using System.Text.Json;
using System.Security.Cryptography;
using System.Text;

if (args.Length != 5) throw new ArgumentException("trace.etl pid fromEpochMs untilEpochMs output.ndjson");
int pid=int.Parse(args[1]);
long from=long.Parse(args[2])*1000, until=long.Parse(args[3])*1000;
if (pid<=0 || from>=until || until-from>120000000) throw new ArgumentOutOfRangeException();
using var input=new ETWTraceEventSource(args[0]);
using var output=new StreamWriter(args[4],false,new UTF8Encoding(false));
var kernel=input.Kernel;
var threads=new HashSet<int>();
var images=new Dictionary<int,string>();
var owners=new Dictionary<int,int>();
var busy=new Dictionary<(int cpu,string owner,long ms),long>();
var cpuFrom=new Dictionary<int,long>();
int parent=-1;
string Owner(int tid,int id) {
    if(tid==0)return "idle";
    int p=owners.GetValueOrDefault(tid,id);
    if(p==pid || threads.Contains(tid))return "worker";
    if(p==parent && parent>0)return "manager";
    if(p==4)return "system";
    string exe=images.GetValueOrDefault(p,"other");
    return exe switch {
        "bun.exe" or "electron.exe" or "mobilecoder.exe" or "node.exe" or "powershell.exe" or "pwsh.exe" or "dotnet.exe" or "wpr.exe" or "msmpeng.exe" or "mobilework.exe" => exe+":"+p,
        _=>"other"
    };
}
var modules=new HashSet<(ulong,string)>();
var pending=new Dictionary<ulong,(long time,int tid,string op,string file,int size)>();
var fileNames=new Dictionary<ulong,string>();
var profile=new Dictionary<(long qpc,int tid),(int tid,int cpu,ulong ip,long time,List<ulong> frames)>();
var stackRefs=new Dictionary<ulong,List<(long qpc,int tid)>>();
long min=long.MaxValue,max=0;
int orphan=0,conflict=0,ends=0,starts=0;
long Us(TraceEvent e) => (e.TimeStamp.ToUniversalTime().Ticks-DateTime.UnixEpoch.Ticks)/10;
bool Inside(long ts) => ts>=from && ts<=until;
string Addr(ulong p) => p.ToString("x");
void Out(object x)=>output.WriteLine(JsonSerializer.Serialize(x));
bool Mine(TraceEvent e)=>e.ProcessID==pid || (e.ProcessID<=0 && threads.Contains(e.ThreadID));
string Label(string file) {
    if(string.IsNullOrWhiteSpace(file))return "?";
    string p=file.Replace('\\','/').ToLowerInvariant();
    var id=Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(p))).Substring(0,12);
    foreach(string anchor in new[]{"/node_modules/","/vendor/mobile-coder-runtime/","/windows/system32/","/apps/desktop/resources/","/workspace/"}) {
        int at=p.LastIndexOf(anchor,StringComparison.Ordinal);
        if(at>=0 && anchor!="/workspace/")return id+":"+p.Substring(at+1);
    }
    // A basename can itself be an account, workspace or document name.
    if(p.Contains("/device/namedpipe/"))return id+":pipe";
    return id+":"+(Path.GetExtension(p) switch {
        ".js" or ".mjs" or ".cjs" or ".ts" or ".dll" or ".exe" or ".json" or ".node" or ".wasm" => "other"+Path.GetExtension(p),
        _=>"other"
    });
}
kernel.ProcessStartGroup+=e=>images[e.ProcessID]=Path.GetFileName(e.ImageFileName??"").ToLowerInvariant();
kernel.ProcessStart+=e=>{if(e.ProcessID==pid && Inside(Us(e))){
    parent=e.ParentID;
    Out(new {k="birth",t=Us(e),image=Path.GetFileName(e.ImageFileName),parent});
}};
kernel.ThreadStartGroup+=e=>{
    owners[e.ThreadID]=e.ProcessID;
    if(e.ProcessID==pid && Inside(Us(e))){threads.Add(e.ThreadID); Out(new{k="thread",t=Us(e),tid=e.ThreadID});}
};
kernel.ThreadStop+=e=>{if(e.ProcessID==pid)threads.Remove(e.ThreadID);};
kernel.ImageLoadGroup+=e=>{
    if(e.ProcessID!=pid && e.ProcessID!=0 && e.ProcessID!=4 && e.ImageBase<0xffff000000000000UL)return;
    var file=Path.GetFileName(e.FileName??"");
    if(modules.Add((e.ImageBase,file))) Out(new{k="image",file,addr=Addr(e.ImageBase),size=e.ImageSize,stamp=e.TimeDateStamp});
};
kernel.ThreadCSwitch+=e=>{
    var t=Us(e); min=Math.Min(min,t); max=Math.Max(max,t);
    if(!Inside(t))return;
    var slot=e.ProcessorNumber;
    if(cpuFrom.TryGetValue(slot,out var prev) && t>prev){
        var who=Owner(e.OldThreadID,e.OldProcessID);
        while(prev<t) {
            var bucket=prev/100000;
            var key=(slot,who,bucket*100);
            long piece=Math.Min(t,(bucket+1)*100000)-prev;
            busy[key]=busy.GetValueOrDefault(key)+piece;
            prev+=piece;
        }
    }
    cpuFrom[slot]=t;
    if(threads.Contains(e.OldThreadID) || e.OldProcessID==pid)
        Out(new{k="out",t,tid=e.OldThreadID,cpu=e.ProcessorNumber,state=(int)e.OldThreadState,reason=(int)e.OldThreadWaitReason,next=Owner(e.NewThreadID,e.NewProcessID),priority=e.OldThreadPriority});
    if(threads.Contains(e.NewThreadID) || e.NewProcessID==pid)
        Out(new{k="in",t,tid=e.NewThreadID,cpu=e.ProcessorNumber,prev=Owner(e.OldThreadID,e.OldProcessID),priority=e.NewThreadPriority});
};
kernel.DispatcherReadyThread+=e=>{
    if(!threads.Contains(e.AwakenedThreadID) && e.AwakenedProcessID!=pid)return;
    long t=Us(e);if(Inside(t)) Out(new{k="ready",t,tid=e.AwakenedThreadID});
};
kernel.PerfInfoSample+=e=>{
    if(!Mine(e))return;
    long t=Us(e);if(!Inside(t))return;
    profile[(e.TimeStampQPC,e.ThreadID)]=(e.ThreadID,e.ProcessorNumber,e.InstructionPointer,t,new());
};
kernel.StackWalkStack+=e=>{
    if(!profile.TryGetValue((e.EventTimeStampQPC,e.ThreadID),out var p)) return;
    for(int i=0;i<e.FrameCount;i++)p.frames.Add(e.InstructionPointer(i));
};
void AddRef(long qpc,int tid,ulong key) {
    if(!profile.ContainsKey((qpc,tid)))return;
    if (!stackRefs.TryGetValue(key,out var list))stackRefs.Add(key,list=new());
    list.Add((qpc,tid));
}
kernel.StackWalkStackKeyUser+=e=>AddRef(e.EventTimeStampQPC,e.ThreadID,e.StackKey);
kernel.StackWalkStackKeyKernel+=e=>AddRef(e.EventTimeStampQPC,e.ThreadID,e.StackKey);
void Define(ulong key,int count,Func<int,ulong> get) {
    if(!stackRefs.Remove(key,out var list))return;
    foreach(var q in list)for(int i=0;i<count;i++)profile[q].frames.Add(get(i));
}
kernel.StackWalkKeyDelete+=e=>Define(e.StackKey,e.FrameCount,e.InstructionPointer);
kernel.StackWalkKeyRundown+=e=>Define(e.StackKey,e.FrameCount,e.InstructionPointer);
void Io(TraceEvent e,string op,ulong irp,ulong fileObject,string file,int size=0) {
    var t=Us(e);if(!Inside(t) || irp==0)return;
    if(op=="open" && fileObject!=0)fileNames[fileObject]=file;
    if(string.IsNullOrEmpty(file))file=fileNames.GetValueOrDefault(fileObject);
    if(op=="close")fileNames.Remove(fileObject);
    if(pending.ContainsKey(irp))conflict++;
    starts++;
    pending[irp]=(t,e.ThreadID,op,Label(file),size);
}
kernel.FileIOCreate+=e=>{if(Mine(e))Io(e,"open",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIORead+=e=>{if(Mine(e))Io(e,"read",e.IrpPtr,e.FileObject,e.FileName,e.IoSize);};
kernel.FileIOWrite+=e=>{if(Mine(e))Io(e,"write",e.IrpPtr,e.FileObject,e.FileName,e.IoSize);};
kernel.FileIOQueryInfo+=e=>{if(Mine(e))Io(e,"query",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIOSetInfo+=e=>{if(Mine(e))Io(e,"set",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIODirEnum+=e=>{if(Mine(e))Io(e,"enum",e.IrpPtr,e.FileObject,e.DirectoryName);};
kernel.FileIOFlush+=e=>{if(Mine(e))Io(e,"flush",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIOCleanup+=e=>{if(Mine(e))Io(e,"cleanup",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIOClose+=e=>{if(Mine(e))Io(e,"close",e.IrpPtr,e.FileObject,e.FileName);};
kernel.FileIOOperationEnd+=e=>{
    if(!pending.Remove(e.IrpPtr,out var p))return;
    long end=Us(e);
    if(end<p.time || end>until){orphan++;return;}
    Out(new{k="io",t=p.time,end,p.tid,p.op,p.file,p.size,status=e.NtStatus});
    ends++;
};
input.Process();
foreach(var (key,duration) in busy) Out(new{k="load",key.cpu,key.owner,key.ms,duration});
foreach(var p in profile.Values)Out(new{k="cpu",t=p.time,p.tid,p.cpu,ip=Addr(p.ip),frames=p.frames.Select(Addr)});
var meta=new {k="stats",pid,from,until,min,max,lost=input.EventsLost,profiles=profile.Count,stacks=profile.Values.Count(p=>p.frames.Count>0),unresolvedStackKeys=stackRefs.Count,starts,ends,orphan,conflict,pending=pending.Count};
Out(meta);
Console.WriteLine(JsonSerializer.Serialize(meta));

