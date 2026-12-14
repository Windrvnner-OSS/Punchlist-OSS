$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$program = Join-Path $env:ProgramFiles 'LibreOffice' 'program'
$soffice = Join-Path $program 'soffice.exe'

# The package feed answers 503 for minutes at a time, so wait longer after each failed attempt.
$attempts = 5
$retrySeconds = if ($env:PUNCHLIST_INSTALL_RETRY_SECONDS) { [int]$env:PUNCHLIST_INSTALL_RETRY_SECONDS } else { 20 }

# Chocolatey's own limit is 45 minutes, longer than the job's 30, so one hung download would end the job before any
# retry ran: each attempt is cut off instead. The limit covers the 360 MB download and the setup together. The
# download takes 4 to 14 s on most runners and 130 to 190 s on a slow one (2 of 18 recent jobs). A 150 s limit then
# cut setup off mid-install, and the retry failed with 1618 (another installation in progress) until the first setup
# finished. A download has hung for four minutes, and its retry
# then finished in seconds.
$attemptSeconds = 400

# Chocolatey can report success after a package feed error without installing anything (#1027).
for ($attempt = 1; $attempt -le $attempts; $attempt++) {
    choco install libreoffice-fresh --no-progress -y --execution-timeout $attemptSeconds
    $installExitCode = $LASTEXITCODE
    if ($installExitCode -eq 0 -and (Test-Path -LiteralPath $soffice -PathType Leaf)) {
        Add-Content -LiteralPath $env:GITHUB_PATH -Value $program -Encoding utf8
        return
    }
    Write-Host "Chocolatey LibreOffice install attempt $attempt did not complete setup (exit code $installExitCode)."
    if ($attempt -lt $attempts) { Start-Sleep -Seconds ($retrySeconds * $attempt) }
}
if ($installExitCode -ne 0) {
    throw "LibreOffice setup failed: choco install libreoffice-fresh exited $installExitCode after $attempts attempts."
}
throw "LibreOffice setup failed: no executable at $soffice after $attempts attempts."
