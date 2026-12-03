param([Parameter(Mandatory = $true)][string]$Name)

$ErrorActionPreference = 'Stop'
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
# Default access (generic read and write) includes READ_CONTROL, which GetAccessControl needs.
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $Name, [System.IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(5000)
    $acl = $pipe.GetAccessControl()
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $allow = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
    $own = @($allow | Where-Object { $_.IdentityReference -eq $userSid -and -not $_.IsInherited })
    $other = @($allow | Where-Object { $_.IdentityReference -ne $userSid })
    $rules | ForEach-Object { Write-Output ('rule {0} {1} {2}' -f $_.AccessControlType, $_.IdentityReference, $_.PipeAccessRights) }
    $allow | ForEach-Object { Write-Output ("{0} {1}" -f $_.IdentityReference, $_.PipeAccessRights) }
    if ($own.Count -eq 0 -or $other.Count -ne 0) {
        throw 'The live pipe DACL must explicitly allow the current user and allow no other principals.'
    }
} finally {
    $pipe.Dispose()
}
