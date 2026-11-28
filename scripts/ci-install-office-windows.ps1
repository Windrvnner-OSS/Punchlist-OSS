$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$program = Join-Path $env:ProgramFiles 'LibreOffice' 'program'
$soffice = Join-Path $program 'soffice.exe'

# Chocolatey can report success after a package feed error without installing anything (#1027).
for ($attempt = 1; $attempt -le 3; $attempt++) {
    choco install libreoffice-fresh --no-progress -y
    $installExitCode = $LASTEXITCODE
    if ($installExitCode -eq 0 -and (Test-Path -LiteralPath $soffice -PathType Leaf)) {
        Add-Content -LiteralPath $env:GITHUB_PATH -Value $program -Encoding utf8
        return
    }
    Write-Host "Chocolatey LibreOffice install attempt $attempt did not complete setup (exit code $installExitCode)."
}
if ($installExitCode -ne 0) {
    throw "LibreOffice setup failed: choco install libreoffice-fresh exited $installExitCode after three attempts."
}
throw "LibreOffice setup failed: no executable at $soffice after three attempts."
