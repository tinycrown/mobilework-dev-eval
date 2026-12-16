$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;using System.Runtime.InteropServices;
public static class CpuSetReadMW {
 [DllImport("kernel32.dll")] static extern bool GetSystemCpuSetInformation(byte[] buffer, int len,out int actual,IntPtr process,int flag);
 public static void Query(){int actual;byte[] b=new byte[65536]; if(!GetSystemCpuSetInformation(b,b.Length,out actual,IntPtr.Zero,0))throw new Exception();
 for(int off=0; off<actual; off+=BitConverter.ToInt32(b,off)) { if(BitConverter.ToInt32(b,off+4)==0) Console.WriteLine(BitConverter.ToUInt16(b,off+12)+","+b[off+14]+","+b[off+15]+","+b[off+18]+","+b[off+20]);}}
}
'@
[CpuSetReadMW]::Query()
