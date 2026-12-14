$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$program = Join-Path $env:ProgramFiles 'LibreOffice' 'program'
$soffice = Join-Path $program 'soffice.exe'

# The package feed answers 503 for minutes at a time, so wait longer after each failed attempt.
$attempts = 5
$retrySeconds = if ($env:PUNCHLIST_INSTALL_RETRY_SECONDS) { [int]$env:PUNCHLIST_INSTALL_RETRY_SECONDS } else { 20 }

# Chocolatey's own limit is 45 minutes, longer than the job's 30, so one hung download would end the job before any
# retry ran: each attempt is cut off instead. The limit covers the 360 MB download and the setup together. The
# download takes 4 to 14 s on most runners and 130 to 190 s on a slow one (2 of 18 recent jobs), and setup takes
# about 90 s. A 150 s limit cut setup off mid-install, and the retry failed with 1618 (another installation in
# progress) until the first setup finished. The attempts also share one budget, so the retries and their waits end
# well inside the job's 30 minutes and a hung feed fails here with a clear message.
$attemptSeconds = 400
$budgetSeconds = 900
$minimumAttemptSeconds = 120
$started = Get-Date

# Chocolatey can report success after a package feed error without installing anything (#1027).
for ($attempt = 1; $attempt -le $attempts; $attempt++) {
    $remaining = [int]($budgetSeconds - ((Get-Date) - $started).TotalSeconds)
    if ($attempt -gt 1 -and $remaining -lt $minimumAttemptSeconds) { break }
    $limit = [Math]::Min($attemptSeconds, $remaining)
    choco install libreoffice-fresh --no-progress -y --execution-timeout $limit
    $installExitCode = $LASTEXITCODE
    if ($installExitCode -eq 0 -and (Test-Path -LiteralPath $soffice -PathType Leaf)) {
        Add-Content -LiteralPath $env:GITHUB_PATH -Value $program -Encoding utf8
        return
    }
    Write-Host "Chocolatey LibreOffice install attempt $attempt did not complete setup (exit code $installExitCode)."
    if ($attempt -lt $attempts) { Start-Sleep -Seconds ($retrySeconds * $attempt) }
}
if ($installExitCode -ne 0) {
    throw "LibreOffice setup failed: choco install libreoffice-fresh exited $installExitCode " +
        "after $($attempt - 1) attempts."
}
throw "LibreOffice setup failed: no executable at $soffice after $($attempt - 1) attempts."
