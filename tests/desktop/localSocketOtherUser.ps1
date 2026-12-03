param([Parameter(Mandatory = $true)][ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Name)

$ErrorActionPreference = 'Stop'
$user = "pl-" + [Guid]::NewGuid().ToString('N').Substring(0, 12)
# net user asks for confirmation of a password longer than 14 characters.
$plain = "aA1!" + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$password = [System.Security.SecureString]::new()
foreach ($character in $plain.ToCharArray()) { $password.AppendChar($character) }
$credential = [PSCredential]::new("$env:COMPUTERNAME\$user", $password)
$probe = Get-Content -Raw (Join-Path $PSScriptRoot 'localSocketAccess.ps1')
# Send the probe as code so the second account needs no workspace access.
$command = "try { & {`n$probe`n} -Name '$Name' -ExpectDenied; exit 0 } catch { Write-Error `$_; exit 1 }"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
net user $user $plain /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not create the alternate local user.' }
try {
        $child = Start-Process -FilePath "$PSHOME\powershell.exe" -Credential $credential -PassThru -LoadUserProfile `
        -WorkingDirectory $env:SystemRoot -ArgumentList @(
        '-NoProfile', '-NonInteractive', '-EncodedCommand', $encoded
    )
    if (-not $child.WaitForExit(12000)) {
        $child.Kill()
        throw 'The alternate-user pipe probe timed out.'
    }
    if ($child.ExitCode -ne 0) {
        throw "The alternate-user pipe probe failed with exit code $($child.ExitCode)."
    }
    Write-Output 'Access denied for a different local user.'
} finally {
    net user $user /delete | Out-Null
}
