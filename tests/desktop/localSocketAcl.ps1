param([Parameter(Mandatory = $true)][string]$Name)

$ErrorActionPreference = 'Stop'
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$rights = [System.IO.Pipes.PipeAccessRights]::ReadPermissions
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new(
    '.', $Name, $rights, [System.IO.Pipes.PipeOptions]::None,
    [System.Security.Principal.TokenImpersonationLevel]::Identification,
    [System.IO.HandleInheritability]::None
)
try {
    $pipe.Connect(5000)
    $acl = $pipe.GetAccessControl()
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $allow = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
    $own = @($allow | Where-Object { $_.IdentityReference -eq $userSid -and -not $_.IsInherited })
    $other = @($allow | Where-Object { $_.IdentityReference -ne $userSid })
    $allow | ForEach-Object { Write-Output ("{0} {1}" -f $_.IdentityReference, $_.PipeAccessRights) }
    if ($own.Count -eq 0 -or $other.Count -ne 0) {
        throw 'The live pipe DACL must explicitly allow the current user and allow no other principals.'
    }
} finally {
    $pipe.Dispose()
}
