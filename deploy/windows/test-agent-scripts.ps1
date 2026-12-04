<#
.SYNOPSIS
    Tests of agent-common.ps1 and install-agent.ps1 that need no elevation and change nothing
    outside a temporary folder. Runs on Windows PowerShell 5.1 and PowerShell 7.

.DESCRIPTION
    - the ACL is built from nothing (owner Administrators, protected, exactly the grants), and
      the read-back check refuses every kind of extra entry;
    - writing it replaces the whole DACL: an explicit entry of a principal that is not granted
      does not survive (on a temporary folder, owner = the current user, as no elevation);
    - the token is read from the first piped line only, never echoed, and piping or passing it
      the wrong way is refused without quoting it.

    Exit code 0 when everything passes.
.EXAMPLE
    powershell -NoProfile -File .\test-agent-scripts.ps1
    pwsh -NoProfile -File .\test-agent-scripts.ps1
#>
#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')

$script:failed = 0
function Test([string] $Name, [scriptblock] $Body) {
    try { & $Body; Write-Output "ok   $Name" }
    catch { $script:failed++; Write-Output "FAIL $Name : $($_.Exception.Message)" }
}
function Assert([bool] $Condition, [string] $What) { if (-not $Condition) { throw $What } }

$svcSid = Get-ServiceSid 'ShadowAgent'
$everyone = 'S-1-1-0'
$full = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
$fileGrants = $full + @(New-AclGrant $svcSid Read)
$dirGrants = $full + @(New-AclGrant $svcSid ReadAndExecute -ThisFolderOnly)

# ------------------------------------------------------------------ ACL construction

Test 'file ACL: owner Administrators, protected, exactly the grants, no inheritance flags' {
    $acl = New-ExactAcl -Grants $fileGrants
    $sddl = $acl.GetSecurityDescriptorSddlForm('Owner, Access')
    Assert ($sddl.StartsWith('O:BAD:P')) "owner/protection: $sddl"
    Assert ($null -eq (Get-AclMismatch $acl $fileGrants)) 'mismatch on its own result'
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    Assert ($rules.Count -eq 3) "rule count $($rules.Count)"
    Assert (-not ($rules | Where-Object { $_.InheritanceFlags -ne 'None' })) 'a file rule has inheritance flags'
}

Test 'folder ACL: inheritable grants and a this-folder-only grant' {
    $acl = New-ExactAcl -Grants $dirGrants -Directory
    Assert ($null -eq (Get-AclMismatch $acl $dirGrants)) 'mismatch on its own result'
    $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    $svc = @($rules | Where-Object { $_.IdentityReference.Value -eq $svcSid })
    $adm = @($rules | Where-Object { $_.IdentityReference.Value -eq $AdminsSid })
    Assert ($svc[0].InheritanceFlags -eq 'None') 'service entry inherits'
    Assert ($adm[0].InheritanceFlags -eq 'ContainerInherit, ObjectInherit') "admins flags $($adm[0].InheritanceFlags)"
}

Test 'mismatch: an entry of a principal not in the allow-list' {
    $acl = New-ExactAcl -Grants $fileGrants
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($everyone), 'Read', 'Allow'))
    Assert ((Get-AclMismatch $acl $fileGrants) -like "*$everyone*not in the allow-list*") 'extra entry accepted'
}

Test 'mismatch: more rights than granted' {
    $acl = New-ExactAcl -Grants $fileGrants
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($svcSid), 'Write', 'Allow'))
    Assert ((Get-AclMismatch $acl $fileGrants) -like '*more rights*') 'extra rights accepted'
}

Test 'mismatch: inheritance not disabled' {
    $acl = New-ExactAcl -Grants $fileGrants
    $acl.SetAccessRuleProtection($false, $false)
    Assert ((Get-AclMismatch $acl $fileGrants) -like '*inheritance*') 'unprotected accepted'
}

Test 'mismatch: owner neither Administrators nor SYSTEM' {
    $acl = New-ExactAcl -Grants $fileGrants
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($UsersSid))
    Assert ((Get-AclMismatch $acl $fileGrants) -like 'owner*') 'owner Users accepted'
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($SystemSid))
    Assert ($null -eq (Get-AclMismatch $acl $fileGrants)) 'owner SYSTEM refused'
}

Test 'mismatch: a deny entry, a missing grant' {
    $acl = New-ExactAcl -Grants $fileGrants
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($svcSid), 'Write', 'Deny'))
    Assert ((Get-AclMismatch $acl $fileGrants) -like 'deny*') 'deny accepted'
    $acl = New-ExactAcl -Grants $full
    Assert ((Get-AclMismatch $acl $fileGrants) -like "no entry for $svcSid") 'missing grant accepted'
}

Test 'mismatch: fewer rights than granted' {
    $acl = New-ExactAcl -Grants $fileGrants
    $wider = $full + @(New-AclGrant $svcSid ReadAndExecute)
    Assert ((Get-AclMismatch $acl $wider) -like "*$svcSid has fewer rights*") 'missing rights accepted'
}

Test 'mismatch: an inheriting entry where this-folder-only is expected, and the reverse' {
    $inheriting = $full + @(New-AclGrant $svcSid ReadAndExecute)
    $acl = New-ExactAcl -Grants $inheriting -Directory
    Assert ((Get-AclMismatch $acl $dirGrants) -like "*$svcSid has inheritance flags ContainerInherit, ObjectInherit*") 'inheriting entry accepted'
    $acl = New-ExactAcl -Grants $dirGrants -Directory
    Assert ((Get-AclMismatch $acl $inheriting) -like "*$svcSid has inheritance flags None*") 'this-folder-only entry accepted'
}

Test 'mismatch: only-container or only-object inheritance on a folder' {
    foreach ($flags in @('ContainerInherit', 'ObjectInherit')) {
        $acl = New-ExactAcl -Grants $dirGrants -Directory
        $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($AdminsSid))
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($AdminsSid), 'FullControl', $flags, 'None', 'Allow'))
        Assert ((Get-AclMismatch $acl $dirGrants) -like "*$AdminsSid has inheritance flags $flags*") "$flags accepted"
    }
}

Test 'mismatch: propagation flags' {
    foreach ($propagation in @('InheritOnly', 'NoPropagateInherit')) {
        $acl = New-ExactAcl -Grants $dirGrants -Directory
        $acl.PurgeAccessRules([Security.Principal.SecurityIdentifier]::new($AdminsSid))
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($AdminsSid), 'FullControl', 'ContainerInherit, ObjectInherit', $propagation, 'Allow'))
        Assert ((Get-AclMismatch $acl $dirGrants) -like "*$AdminsSid has propagation flags $propagation*") "$propagation accepted"
    }
}

Test 'mismatch: a second entry for a granted principal' {
    $acl = New-ExactAcl -Grants $dirGrants -Directory
    # Same SID again, inherit-only with full control: the folder's children would get it. SDDL, because
    # AddAccessRule merges entries of one SID; a DACL on disk can hold both.
    $acl.SetSecurityDescriptorSddlForm($acl.GetSecurityDescriptorSddlForm('All') + "(A;OICIIO;FA;;;$svcSid)")
    Assert (@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $svcSid }).Count -eq 2) 'setup: not two entries'
    Assert ((Get-AclMismatch $acl $dirGrants) -like "more than one entry for $svcSid") 'second entry accepted'
}

# ------------------------------------------------------------------ writing replaces the DACL

Test 'written folder and file ACLs read back exactly (only the owner differs without elevation)' {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('shadow-acl-test-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    $file = Join-Path $dir 'agent.token'
    [IO.File]::WriteAllBytes($file, [byte[]](1, 2, 3))
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    try {
        foreach ($case in @(
                @{ Path = $file; Grants = $fileGrants + @(New-AclGrant $me FullControl); Directory = $false },
                @{ Path = $dir; Grants = $dirGrants + @(New-AclGrant $me FullControl); Directory = $true })) {
            $acl = New-ExactAcl -Grants $case.Grants -Directory:$case.Directory
            $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($me))
            Set-Acl -LiteralPath $case.Path -AclObject $acl
            $back = Get-Acl -LiteralPath $case.Path
            Assert (($back -is [Security.AccessControl.DirectorySecurity]) -eq $case.Directory) "type of $($case.Path)"
            # Setting the owner to Administrators needs elevation; check everything else.
            $back.SetOwner([Security.Principal.SecurityIdentifier]::new($AdminsSid))
            $why = Get-AclMismatch $back $case.Grants
            Assert ($null -eq $why) "$($case.Path): $why"
        }
    }
    finally { Remove-Item -LiteralPath $dir -Recurse -Force }
}

Test 'writing the ACL drops an explicit entry of a principal that is not granted' {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('shadow-acl-test-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    try {
        $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        # What an older install (or anyone with WRITE_DAC) may have left: an explicit Everyone entry.
        $before = Get-Acl -LiteralPath $dir
        $before.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($everyone), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
        Set-Acl -LiteralPath $dir -AclObject $before
        Assert (@((Get-Acl -LiteralPath $dir).Access | Where-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value -eq $everyone }).Count -gt 0) 'setup: no Everyone entry'

        # The real grants plus the current user (who must keep access to delete the folder);
        # owner = the current user, since setting Administrators needs elevation.
        $grants = $dirGrants + @(New-AclGrant $me FullControl)
        $acl = New-ExactAcl -Grants $grants -Directory
        $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($me))
        Set-Acl -LiteralPath $dir -AclObject $acl

        $after = Get-Acl -LiteralPath $dir
        Assert $after.AreAccessRulesProtected 'not protected'
        $sids = @($after.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value })
        Assert ($sids -notcontains $everyone) 'the Everyone entry survived'
        Assert ((Get-AclMismatch $after $grants) -like 'owner*') "only the owner should differ: $(Get-AclMismatch $after $grants)"
    }
    finally { Remove-Item -LiteralPath $dir -Recurse -Force }
}

# ------------------------------------------------------------------ token input

$token = 'pipe-token-0123456789abcdef0123456789'

Test 'token: first piped line, trimmed' {
    $bytes = Read-AgentToken -PipedLines @("  $token  ", 'second line') -FromPipeline
    Assert ([Text.Encoding]::UTF8.GetString($bytes) -eq $token) 'wrong token'
}

Test 'token: piped non-text and nothing piped are refused without the value' {
    foreach ($case in @(@{ Lines = @(, [object[]]@(12345678901234567890123456789012345)) }, @{ Lines = @() })) {
        try { Read-AgentToken -PipedLines $case.Lines -FromPipeline | Out-Null; throw 'not refused' }
        catch { Assert ($_.Exception.Message -ne 'not refused') 'not refused'; Assert ($_.Exception.Message -notmatch '1234567890') 'value echoed' }
    }
}

Test 'token: a short piped token is refused without the value' {
    try { Read-AgentToken -PipedLines @('short-secret') -FromPipeline | Out-Null; throw 'not refused' }
    catch { Assert ($_.Exception.Message -notmatch 'short-secret|not refused') $_.Exception.Message }
}

$installer = Join-Path $PSScriptRoot 'install-agent.ps1'
$publish = Join-Path $PSScriptRoot 'agent\publish'
$canRunInstaller = Test-Path -LiteralPath (Join-Path $publish 'ShadowAgent.dll')

# Everything the installer writes on any stream, or the error it stops with, as text.
function Invoke-Installer([scriptblock] $Call) {
    $out = try { & $Call *>&1 | Out-String } catch { "ERROR: $($_.Exception.Message)" }
    return $out
}

Test 'installer: piped token without -TokenFromStdin is refused and not quoted' {
    $out = Invoke-Installer { $token | & $installer -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf }
    Assert ($out -match 'add -TokenFromStdin') $out
    Assert ($out -notmatch [regex]::Escape($token)) 'token in output'
}

Test 'installer: the hidden pipeline parameter given as an argument is refused and not quoted' {
    $out = Invoke-Installer { & $installer -TokenPipeline $token -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf }
    Assert ($out -match 'never a command-line argument') $out
    Assert ($out -notmatch [regex]::Escape($token)) 'token in output'
}

Test 'installer: -TokenFromStdin with nothing piped is refused' {
    $out = Invoke-Installer { & $installer -TokenFromStdin -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf }
    Assert ($out -match 'needs the token piped in') $out
}

if ($canRunInstaller) {
    Test 'installer: piped token with -TokenFromStdin -WhatIf -Verbose runs and never prints it' {
        $out = Invoke-Installer { @($token, 'ignored') | & $installer -TokenFromStdin -SetToken -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf -Verbose }
        Assert ($out -match 'Dry run') $out
        Assert ($out -notmatch 'ERROR:') $out
        Assert ($out -notmatch [regex]::Escape($token)) 'token in output'
        Assert ($out -match 'ProgramData|ShadowAssistant\\agent') 'no data path in the plan'
    }
}
else {
    Write-Output "skip installer -WhatIf run: $publish has no published service (dotnet publish src\ShadowAgent -c Release -o publish)"
}

if ($script:failed) { Write-Output "$script:failed test(s) failed"; exit 1 }
Write-Output 'all passed'
