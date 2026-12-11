param(
    [Parameter(Mandatory)][ValidateSet('Probe','Save')][string]$Action,
    [Parameter(Mandatory)][int]$DebugPort,
    [Parameter(Mandatory)][string]$ClientRoot,
    [Parameter(Mandatory)][string]$CaseDirectory,
    [Parameter(Mandatory)][string]$Destination
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$client = (Resolve-Path -LiteralPath $ClientRoot).ProviderPath
$caseDir = (Resolve-Path -LiteralPath $CaseDirectory).ProviderPath
$destinationDir = (Resolve-Path -LiteralPath (Split-Path -Parent $Destination)).ProviderPath
$target = Join-Path $destinationDir (Split-Path -Leaf $Destination)
if ($destinationDir -ne (Join-Path $caseDir 'downloads') -or (Test-Path -LiteralPath $target)) {
    throw '保存目标不是本题新建的下载文件'
}

$owners = @(Get-NetTCPConnection -State Listen -LocalPort $DebugPort |
    Where-Object { $_.LocalAddress -in '127.0.0.1','::1','0.0.0.0','::' } |
    Select-Object -ExpandProperty OwningProcess -Unique)
if ($owners.Count -ne 1) { throw '无法唯一定位测试窗口的 Electron 进程' }
$owner = [int]$owners[0]
$exe = (Get-Process -Id $owner).Path
if (-not $exe -or (Split-Path -Leaf $exe) -ne 'electron.exe' -or
    -not $exe.StartsWith($client + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
    throw '调试端口不是指定工作树的 Electron'
}
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;
using System.Text;
public static class MobileWorkEvalWindows {
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr window, uint command);
    private delegate bool EnumWindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumWindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendText(IntPtr window, uint message, UIntPtr count, string value, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)]
    private static extern IntPtr ReadText(IntPtr window, uint message, UIntPtr count, StringBuilder value, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    private static extern bool PostMessage(IntPtr window, uint message, UIntPtr wparam, IntPtr lparam);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder name, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, StringBuilder text, int size);

    public static IntPtr[] FindOwnedDialogs(int processId, string[] titles) {
        var dialogs = new List<IntPtr>();
        EnumWindows((window, _) => {
            uint process, parentProcess;
            GetWindowThreadProcessId(window, out process);
            if (process != processId || !IsWindowVisible(window)) return true;
            var owner = GetWindow(window, 4);
            if (owner == IntPtr.Zero) return true;
            GetWindowThreadProcessId(owner, out parentProcess);
            if (parentProcess != process || ClassOf(owner) != "Chrome_WidgetWin_1" || ClassOf(window) != "#32770") return true;
            var title = new StringBuilder(256);
            GetWindowText(window, title, title.Capacity);
            var actualTitle = title.ToString();
            foreach (var expectedTitle in titles) {
                if (string.Equals(actualTitle, expectedTitle, StringComparison.OrdinalIgnoreCase)) {
                    dialogs.Add(window);
                    break;
                }
            }
            return true;
        }, IntPtr.Zero);
        return dialogs.ToArray();
    }

    private static string ClassOf(IntPtr window) {
        var name = new StringBuilder(256);
        GetClassName(window, name, name.Capacity);
        return name.ToString();
    }

    public static IntPtr FindControl(IntPtr dialog, int processId, int controlId, string className) {
        var matches = new List<IntPtr>();
        EnumChildWindows(dialog, (window, _) => {
            uint process;
            GetWindowThreadProcessId(window, out process);
            if (process == processId && GetDlgCtrlID(window) == controlId &&
                ClassOf(window) == className && IsWindowVisible(window) && IsWindowEnabled(window)) matches.Add(window);
            return true;
        }, IntPtr.Zero);
        return matches.Count == 1 ? matches[0] : IntPtr.Zero;
    }

    public static bool SetFileName(IntPtr edit, string path) {
        const uint abortIfHung = 2;
        UIntPtr result;
        if (SendText(edit, 0x000C, UIntPtr.Zero, path, abortIfHung, 1000, out result) == IntPtr.Zero || result == UIntPtr.Zero) return false;
        var buffer = new StringBuilder(path.Length + 2);
        return ReadText(edit, 0x000D, (UIntPtr)buffer.Capacity, buffer, abortIfHung, 1000, out result) != IntPtr.Zero &&
            string.Equals(path, buffer.ToString(), StringComparison.Ordinal);
    }

    public static bool Click(IntPtr dialog, IntPtr button, int id) {
        return PostMessage(dialog, 0x0111, (UIntPtr)id, button);
    }
}
"@

$titles = @('另存为', 'Save As')
function Find-SaveDialogs {
    [MobileWorkEvalWindows]::FindOwnedDialogs($owner, $titles)
}

if ($Action -eq 'Probe') {
    if (@(Find-SaveDialogs).Count -ne 0) { throw '测试窗口已有保存对话框' }
    Write-Output 'ready'
    exit
}

$end = [DateTime]::UtcNow.AddSeconds(8)
$dialog = [IntPtr]::Zero
$edit = [IntPtr]::Zero
$save = [IntPtr]::Zero
while ([DateTime]::UtcNow -lt $end) {
    $dialogs = @(Find-SaveDialogs)
    if ($dialogs.Count -gt 1) { throw '保存对话框出现多个候选' }
    if ($dialogs.Count -eq 1) {
        $dialog = [IntPtr]$dialogs[0]
        $edit = [MobileWorkEvalWindows]::FindControl($dialog, $owner, 1001, 'Edit')
        $save = [MobileWorkEvalWindows]::FindControl($dialog, $owner, 1, 'Button')
        if ($edit -ne [IntPtr]::Zero -and $save -ne [IntPtr]::Zero) { break }
    }
    Start-Sleep -Milliseconds 150
}
if ($dialog -eq [IntPtr]::Zero) { throw '未观察到测试窗口的保存对话框' }

try {
    if ($edit -eq [IntPtr]::Zero -or $save -eq [IntPtr]::Zero) { throw '无法唯一定位文件名和保存按钮' }
    $dialogs = @(Find-SaveDialogs)
    if ($dialogs.Count -ne 1 -or $dialogs[0] -ne $dialog) { throw '保存对话框归属已变化' }
    if (-not [MobileWorkEvalWindows]::SetFileName($edit, $target) -or (Test-Path -LiteralPath $target)) {
        throw '无法确认保存在本题隔离目录的新文件'
    }
    if (-not [MobileWorkEvalWindows]::Click($dialog, $save, 1)) { throw '无法提交测试窗口的保存操作' }
    Write-Output 'invoked'
} catch {
    $dialogs = @(Find-SaveDialogs)
    if ($dialogs.Count -eq 1 -and $dialogs[0] -eq $dialog) {
        $cancel = [MobileWorkEvalWindows]::FindControl($dialog, $owner, 2, 'Button')
        if ($cancel -ne [IntPtr]::Zero) { [void][MobileWorkEvalWindows]::Click($dialog, $cancel, 2) }
    }
    throw
}
