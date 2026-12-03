param(
    [Parameter(Mandatory = $true)]
    [string]$Name,
    [switch]$ExpectDenied
)

$ErrorActionPreference = 'Stop'
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $Name)
try {
    $pipe.Connect(5000)
    if ($ExpectDenied) {
        throw "Unexpected connection to local pipe $Name"
    }
    Write-Output "Connected to local pipe $Name"
} catch {
    $cause = $_.Exception.GetBaseException()
    if (-not $ExpectDenied -or $cause -isnot [UnauthorizedAccessException]) {
        throw
    }
    Write-Output "Access denied by local pipe $Name"
} finally {
    $pipe.Dispose()
}
