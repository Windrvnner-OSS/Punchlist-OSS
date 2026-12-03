param([Parameter(Mandatory = $true)][ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Name)

$ErrorActionPreference = 'Stop'
$user = "pl-" + [Guid]::NewGuid().ToString('N').Substring(0, 12)
# net user asks for confirmation of a password longer than 14 characters.
$plain = "aA1!" + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$password = [System.Security.SecureString]::new()
foreach ($character in $plain.ToCharArray()) { $password.AppendChar($character) }
$probe = Get-Content -Raw (Join-Path $PSScriptRoot 'localSocketAccess.ps1')
# Send the probe as code so the second account needs no workspace access.
$command = "try { & {`n$probe`n} -Name '$Name' -ExpectDenied; exit 0 } catch { Write-Error `$_; exit 1 }"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
net user $user $plain /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not create the alternate local user.' }
try {
    # Start-Process -Credential fails from a non-interactive session; ProcessStartInfo logs the user on directly.
    $start = [System.Diagnostics.ProcessStartInfo]::new("$PSHOME\powershell.exe")
    $start.Arguments = "-NoProfile -NonInteractive -EncodedCommand $encoded"
    $start.UserName = $user
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $password
    $start.LoadUserProfile = $true
    $start.WorkingDirectory = $env:SystemRoot
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $child = [System.Diagnostics.Process]::Start($start)
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    if (-not $child.WaitForExit(12000)) {
        $child.Kill()
        throw 'The alternate-user pipe probe timed out.'
    }
    Write-Output $output.Result
    if ($child.ExitCode -ne 0) {
        throw "The alternate-user pipe probe failed with exit code $($child.ExitCode): $($errors.Result)"
    }
    Write-Output 'Access denied for a different local user.'
} finally {
    net user $user /delete | Out-Null
}
