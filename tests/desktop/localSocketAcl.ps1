param([Parameter(Mandatory = $true)][string]$Name)

$ErrorActionPreference = 'Stop'
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$networkSid = 'S-1-5-2'
$readWrite = [System.IO.Pipes.PipeAccessRights]::ReadWrite
# Default access (generic read and write) includes READ_CONTROL, which GetAccessControl needs.
$pipe = [System.IO.Pipes.NamedPipeClientStream]::new('.', $Name, [System.IO.Pipes.PipeDirection]::InOut)
try {
    $pipe.Connect(5000)
    $acl = $pipe.GetAccessControl()
    $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    $allow = @($rules | Where-Object { $_.AccessControlType -eq 'Allow' })
    $own = @($allow | Where-Object { $_.IdentityReference -eq $userSid -and -not $_.IsInherited })
    $other = @($allow | Where-Object { $_.IdentityReference -ne $userSid })
    $networkDeny = @($rules | Where-Object {
        $_.AccessControlType -eq 'Deny' -and
        $_.IdentityReference.Value -eq $networkSid -and
        -not $_.IsInherited -and
        ($_.PipeAccessRights -band $readWrite) -eq $readWrite
    })
    $rules | ForEach-Object {
        Write-Output ('rule {0} {1} {2}' -f $_.AccessControlType, $_.IdentityReference, $_.PipeAccessRights)
    }
    if (-not $acl.AreAccessRulesProtected) {
        throw 'The live pipe DACL must be protected from inheritance.'
    }
    # A network logon by the current user matches both rules, so the deny must be evaluated first.
    if (-not $acl.AreAccessRulesCanonical) {
        throw 'The live pipe DACL must place explicit deny rules before explicit allow rules.'
    }
    if ($networkDeny.Count -eq 0) {
        throw 'The live pipe DACL must explicitly deny read and write access to the Network SID (S-1-5-2).'
    }
    if ($own.Count -eq 0 -or $other.Count -ne 0) {
        throw 'The live pipe DACL must explicitly allow the current user and allow no other principals.'
    }
} finally {
    $pipe.Dispose()
}
