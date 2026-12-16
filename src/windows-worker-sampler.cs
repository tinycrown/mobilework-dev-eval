// Loaded once by Windows PowerShell Add-Type. Do not emit process command lines or paths.
// 64-bit Windows SYSTEM_PROCESS_INFORMATION (0x100) + SYSTEM_THREAD_INFORMATION (0x50).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class WorkerProbe {
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int type, IntPtr buffer, int length, out int needed);
    [DllImport("kernel32.dll")] static extern IntPtr OpenThread(int rights, bool inherit, int tid);
    [DllImport("kernel32.dll")] static extern bool GetThreadIOPendingFlag(IntPtr thread, out bool pending);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int rights, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool GetProcessIoCounters(IntPtr process, out IO io);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr process, out long born, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool GetProcessInformation(IntPtr process, int type, ref Power power, int size);
    struct Power { public uint version, mask, state; }
    struct IO { public long reads, writes, other, readBytes, writeBytes, otherBytes; }
    static int I(IntPtr p,int i) { return Marshal.ReadInt32(p,i); }
    static long L(IntPtr p,int i) { return Marshal.ReadInt64(p,i); }
    const int Header=256, ThreadSize=80;
    static long Born(IntPtr p) {return L(p,32);}
    static bool Descends(IntPtr candidate, Dictionary<int,IntPtr> tree, int root) {
        for(int i=0; i<32; ++i) {
            int parent=I(candidate,88);
            IntPtr ancestor;
            if (!tree.TryGetValue(parent,out ancestor) || Born(ancestor)>Born(candidate)) return false;
            if (parent==root) return true;
            candidate=ancestor;
        }
        return false;
    }
    static string Name(IntPtr p) {
        int n=(ushort)Marshal.ReadInt16(p,56);
        return n==0 ? "" : Marshal.PtrToStringUni(Marshal.ReadIntPtr(p,64),n/2);
    }
    static long Ms(long time) {return (time-116444736000000000L)/10000;}
    static void Sample(IntPtr p,long at,long idle,long total) {
        int count=I(p,4),pid=I(p,80),ready=0,running=0,waiting=0,tid=0;
        long first=long.MaxValue;
        IntPtr main=IntPtr.Zero;
        for(int i=0;i<count;i++) {
            IntPtr t=p+Header+i*ThreadSize;
            if(I(t,40)!=pid) throw new InvalidOperationException("thread layout");
            int state=I(t,68);
            if (state==1 || state==7) ready++;
            if (state==2) running++;
            if (state==5) waiting++;
            if(L(t,16)<first) { first=L(t,16);main=t;tid=I(t,48); }
        }
        if(main==IntPtr.Zero) return;
        IntPtr h=OpenProcess(0x1000,false,pid); // query limited information
        IO io=new IO();bool measured=false;
        int throttled=-1;
        if(h!=IntPtr.Zero) {
            try {
                long created,exit,k,u;
                if(!GetProcessTimes(h,out created,out exit,out k,out u)||created!=Born(p)) return;
                measured=GetProcessIoCounters(h,out io);
                Power power=new Power{version=1};
                if(GetProcessInformation(h,4,ref power,12) && (power.mask&1)!=0) throttled=(int)(power.state&1);
            } finally {CloseHandle(h);}
        }
        int pending=-1;
        IntPtr th=OpenThread(0x40,false,tid); // THREAD_QUERY_INFORMATION
        if(th!=IntPtr.Zero) {
            try {bool flag;if(GetThreadIOPendingFlag(th,out flag)) pending=flag?1:0;} finally {CloseHandle(th);}
        }
        Console.WriteLine(String.Join(",",new long[]{at,pid,I(p,88),Ms(Born(p)),Born(p),
            L(p,40),L(p,48),L(p,24),(uint)I(p,128),(uint)I(p,16),
            measured?io.reads:-1,measured?io.writes:-1,measured?io.readBytes:-1,measured?io.writeBytes:-1,
            measured?io.other:-1,count,running,ready,waiting,tid,L(main,8),L(main,0),(uint)I(main,64),
            I(main,68),I(main,68)==5?I(main,72):-1,pending,I(main,56),I(main,60),throttled,idle,total}));
    }
    public static void Run(int root,long rootTicks,int interval) {
        if(IntPtr.Size!=8)throw new PlatformNotSupportedException();
        var quit=new ManualResetEvent(false);
        new Thread(()=>{try{Console.ReadLine();}finally{quit.Set();}}){IsBackground=true}.Start();
        int size=4*1024*1024, needed;
        IntPtr buf=Marshal.AllocHGlobal(size);
        bool init=false;
        var tree=new Dictionary<int,IntPtr>();
        try {
            do {
                var timer=Stopwatch.StartNew();
                int status=NtQuerySystemInformation(5,buf,size,out needed);
                if(status==unchecked((int)0xc0000004) && needed>size && needed<128*1024*1024) {
                    size=needed+1024*1024;
                    buf=Marshal.ReAllocHGlobal(buf,(IntPtr)size);
                    continue;
                }
                if(status!=0)throw new InvalidOperationException("snapshot unavailable");
                long at=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),idle,kernel,user;
                if(!GetSystemTimes(out idle,out kernel,out user)) idle=kernel=user=-1;
                tree.Clear();
                for(int off=0;;) {
                    if(off<0||off>needed-Header)throw new InvalidOperationException("process layout");
                    IntPtr p=buf+off;
                    int next=I(p,0),len=next==0?needed-off:next;
                    if(len<Header || len>needed-off || I(p,4)<0 || I(p,4)>(len-Header)/ThreadSize)
                        throw new InvalidOperationException("invalid snapshot");
                    tree[I(p,80)]=p;
                    if(next==0)break;
                    off+=next;
                }
                IntPtr head;
                // CIM creation ticks have microsecond resolution. Native times are 100 ns.
                if(!tree.TryGetValue(root,out head) || (Born(head)+504911232000000000L)/10!=rootTicks/10) {
                    Console.WriteLine("ROOT_CHANGED");break;
                }
                bool found=false;
                foreach(var entry in tree) {
                    IntPtr p=entry.Value;
                    if(entry.Key==root || at-Ms(Born(p))>45000 || !Descends(p,tree,root))continue;
                    string name=Name(p).ToLowerInvariant();
                    if(name!="bun.exe" && name!="mobile-coder.exe" && name!="mobilecoder.exe" && name!="opencode.exe")continue;
                    Sample(p,at,idle,kernel+user);
                    found=true;
                }
                if(!init){Console.WriteLine("READY");init=true;}
                if(quit.WaitOne(Math.Max(5,(found?interval:Math.Max(100,interval))-(int)timer.ElapsedMilliseconds))) break;
            } while(!quit.WaitOne(0));
        } finally { Marshal.FreeHGlobal(buf); }
    }
}
