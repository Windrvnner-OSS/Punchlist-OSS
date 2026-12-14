param([Parameter(Mandatory = $true)][ValidatePattern('^[a-zA-Z0-9-]+$')][string]$Name)

$ErrorActionPreference = 'Stop'
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$user = "pl-" + [Guid]::NewGuid().ToString('N').Substring(0, 12)
# net user asks for confirmation of a password longer than 14 characters.
$plain = "aA1!" + [Guid]::NewGuid().ToString('N').Substring(0, 10)
$password = [System.Security.SecureString]::new()
foreach ($character in $plain.ToCharArray()) { $password.AppendChar($character) }
# CreateProcessWithLogon limits the command line to 1024 characters, so the probe runs from its file.
$probe = Join-Path $PSScriptRoot 'localSocketAccess.ps1'
net user $user $plain /add | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not create the alternate local user.' }
Write-Output "alternate user created after $($clock.ElapsedMilliseconds) ms"
try {
    # Start-Process -Credential fails from a non-interactive session; ProcessStartInfo logs the user on directly.
    $start = [System.Diagnostics.ProcessStartInfo]::new("$PSHOME\powershell.exe")
    $start.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probe`" -Name $Name -ExpectDenied"
    $start.UserName = $user
    $start.Domain = $env:COMPUTERNAME
    $start.Password = $password
    # Starting the probe as the new user took 22 s on a CI runner (75 s for the whole check under load).
    # Loading the profile is the documented slow part of that start, and the probe needs no profile.
    $start.LoadUserProfile = $false
    $start.WorkingDirectory = $env:SystemRoot
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $child = [System.Diagnostics.Process]::Start($start)
    Write-Output "alternate user process started after $($clock.ElapsedMilliseconds) ms"
    $output = $child.StandardOutput.ReadToEndAsync()
    $errors = $child.StandardError.ReadToEndAsync()
    if (-not $child.WaitForExit(12000)) {
        $child.Kill()
        throw 'The alternate-user pipe probe timed out.'
    }
    Write-Output $output.Result
    Write-Output "alternate user probe finished after $($clock.ElapsedMilliseconds) ms"
    if ($child.ExitCode -ne 0) {
        throw "The alternate-user pipe probe failed with exit code $($child.ExitCode): $($errors.Result)"
    }
    if ($output.Result -notmatch "Access denied by local pipe $([regex]::Escape($Name))") {
        throw "The probe did not report a denied pipe: $($output.Result)"
    }
    Write-Output 'Access denied for a different local user.'
} finally {
    net user $user /delete | Out-Null
    Write-Output "alternate user deleted after $($clock.ElapsedMilliseconds) ms"
}
