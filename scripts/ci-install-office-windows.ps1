$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

for ($attempt = 1; $attempt -le 3; $attempt++) {
    choco install libreoffice-fresh --no-progress -y
    $installExitCode = $LASTEXITCODE
    if ($installExitCode -eq 0) {
        break
    }
    Write-Host "Chocolatey LibreOffice install attempt $attempt failed with exit code $installExitCode."
}
if ($installExitCode -ne 0) {
    throw "LibreOffice setup failed: choco install libreoffice-fresh exited $installExitCode after three attempts."
}

$program = Join-Path $env:ProgramFiles 'LibreOffice' 'program'
$soffice = Join-Path $program 'soffice.exe'
if (-not (Test-Path -LiteralPath $soffice -PathType Leaf)) {
    throw "LibreOffice setup failed: no executable at $soffice."
}
Add-Content -LiteralPath $env:GITHUB_PATH -Value $program -Encoding utf8
