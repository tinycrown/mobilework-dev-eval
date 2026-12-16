# Launched with Windows consent. Only this bounded WPR controller needs elevation.
# The caller can send only fixed commands. It cannot supply a filename, profile or shell code.
$ErrorActionPreference='Stop'
$id='__PROBE_ID__'
$pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $id, [IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::Asynchronous,[Security.Principal.TokenImpersonationLevel]::Anonymous)
$wpr=Join-Path ([Environment]::SystemDirectory) 'wpr.exe'
$running=$false
function Send-WorkerEvent($message) { $writer.WriteLine($message); $writer.Flush() }
function Invoke-WorkerWpr([string[]]$Params) {
    $null=& $wpr @Params 2>&1
    if ($LASTEXITCODE -ne 0) { throw "wpr-$LASTEXITCODE" }
}
try {
    $pipe.Connect(5000)
    $writer=[IO.StreamWriter]::new($pipe,[Text.UTF8Encoding]::new($false))
    $reader=[IO.StreamReader]::new($pipe)
    $folder=Join-Path ([IO.Path]::GetTempPath()) ('mw24-'+[guid]::NewGuid().ToString('N'))
    $null=New-Item -Path $folder -ItemType Directory -ErrorAction Stop
    $profile=Join-Path $folder 'kernel.wprp'
    [IO.File]::WriteAllBytes($profile,[Convert]::FromBase64String('__PROFILE__'))
    $deadline=[DateTime]::UtcNow.AddMinutes(40)
    $n=0
    Send-WorkerEvent ('READY '+$folder)
    $read=$reader.ReadLineAsync()
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($running -and [DateTime]::UtcNow -ge $limit) {
            Invoke-WorkerWpr -Params @('-stop',$file,'-skipPdbGen','-instancename',$id)
            $running=$false
            Send-WorkerEvent ('SAVED '+$n)
        }
        if (!$read.Wait(250)) { continue }
        $req=$read.Result
        if ($null -eq $req -or $req -eq 'EXIT') { break }
        if ($req -eq 'BEGIN' -and !$running -and $n -lt 12) {
            $n++
            $file=Join-Path $folder ("worker-$n.etl")
            if (([IO.DriveInfo]::new([IO.Path]::GetPathRoot($folder))).AvailableFreeSpace -lt 6GB) { throw 'space' }
            Invoke-WorkerWpr -Params @('-start',($profile+'!MW24'),'-filemode','-instancename',$id)
            $running=$true
            $limit=[DateTime]::UtcNow.AddSeconds(48)
            Send-WorkerEvent ('STARTED '+$n)
        } elseif ($req -eq 'END' -and $running) {
            $limit=[DateTime]::UtcNow
        }
        $read=$reader.ReadLineAsync()
    }
} catch {
    $msg=$_.Exception.Message
    if ($msg -notmatch '^(wpr--?[0-9]+|space)$') {$msg='controller'}
    if($pipe.IsConnected) { Send-WorkerEvent ('ERROR '+$msg) }
} finally {
    if ($running) { & $wpr -cancel -instancename $id | Out-Null }
    $pipe.Dispose()
}
