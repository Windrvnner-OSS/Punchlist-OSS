param(
    [Parameter(Mandatory = $true)]
    [string]$Name,
    [string]$ComputerName = '.',
    [switch]$Control,
    [switch]$RejectRemote,
    [switch]$ExpectDenied
)

$ErrorActionPreference = 'Stop'
if ($Control) {
    Add-Type @'
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;

public static class RemotePipeControl {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern SafeFileHandle CreateNamedPipe(
        string name, uint openMode, uint pipeMode, uint instances,
        uint outBuffer, uint inBuffer, uint timeout, System.IntPtr security);
}
'@
    # Duplex access; the pipe mode is PIPE_ACCEPT_REMOTE_CLIENTS (zero) or PIPE_REJECT_REMOTE_CLIENTS (8).
    $mode = if ($RejectRemote) { 8 } else { 0 }
    $handle = [RemotePipeControl]::CreateNamedPipe(
        "\\.\pipe\$Name", 3, $mode, 1, 4096, 4096, 0, [IntPtr]::Zero
    )
    if ($handle.IsInvalid) {
        throw [ComponentModel.Win32Exception]::new([Runtime.InteropServices.Marshal]::GetLastWin32Error())
    }
    try {
        Write-Output "Remote control listening on $Name. Press Enter after the client check."
        [void][Console]::ReadLine()
    } finally {
        $handle.Dispose()
    }
    return
}

$pipe = [System.IO.Pipes.NamedPipeClientStream]::new($ComputerName, $Name)
try {
    $pipe.Connect(5000)
    if ($ExpectDenied) {
        throw "Unexpected connection to $ComputerName on $Name"
    }
    Write-Output "Connected to $ComputerName on $Name"
} catch {
    $cause = $_.Exception.GetBaseException()
    if (-not $ExpectDenied -or $cause -isnot [UnauthorizedAccessException]) {
        throw
    }
    Write-Output "Access denied by $ComputerName on $Name"
} finally {
    $pipe.Dispose()
}
