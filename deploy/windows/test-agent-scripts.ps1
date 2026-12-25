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

# ------------------------------------------------------------------ service + tray publish folders

function New-TempDir {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('shadow-agent-test-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $dir | Out-Null
    return $dir
}

Test 'publish clash: a shared file must be identical, other files may differ' {
    $svc = New-TempDir; $tray = New-TempDir
    try {
        [IO.File]::WriteAllBytes((Join-Path $svc 'Shadow.Pipe.dll'), [byte[]](1, 2, 3))
        [IO.File]::WriteAllBytes((Join-Path $tray 'Shadow.Pipe.dll'), [byte[]](1, 2, 3))
        [IO.File]::WriteAllBytes((Join-Path $svc 'ShadowAgent.dll'), [byte[]](9))
        [IO.File]::WriteAllBytes((Join-Path $tray 'ShadowTray.dll'), [byte[]](8))
        Assert ($null -eq (Get-PublishClash $svc $tray)) "identical shared file refused: $(Get-PublishClash $svc $tray)"
        [IO.File]::WriteAllBytes((Join-Path $tray 'Shadow.Pipe.dll'), [byte[]](1, 2, 4))
        Assert ((Get-PublishClash $svc $tray) -like 'Shadow.Pipe.dll differs*') 'different shared file accepted'
        New-Item -ItemType Directory -Path (Join-Path $svc 'sub'), (Join-Path $tray 'sub') | Out-Null
        [IO.File]::WriteAllBytes((Join-Path $tray 'Shadow.Pipe.dll'), [byte[]](1, 2, 3))
        [IO.File]::WriteAllBytes((Join-Path $svc 'sub\x.txt'), [byte[]](1))
        [IO.File]::WriteAllBytes((Join-Path $tray 'sub\x.txt'), [byte[]](2))
        Assert ((Get-PublishClash $svc $tray) -like 'sub\x.txt differs*') 'different file in a subfolder accepted'
    }
    finally { Remove-Item -LiteralPath $svc, $tray -Recurse -Force }
}

Test 'service account: LocalService logon, ACLs and the LSA right on the service SID' {
    Assert ($ServiceAccount -eq 'NT AUTHORITY\LocalService') "account $ServiceAccount"
    Assert ($ServiceSidName -eq 'NT SERVICE\ShadowAgent') "service SID name $ServiceSidName"
    Assert ($svcSid -like 'S-1-5-80-*') "service SID $svcSid"
}

$installer = Join-Path $PSScriptRoot 'install-agent.ps1'
$uninstaller = Join-Path $PSScriptRoot 'uninstall-agent.ps1'
$publish = Join-Path $PSScriptRoot 'agent\publish'
$trayPublish = Join-Path $PSScriptRoot 'tray\publish'
$canRunInstaller = (Test-Path -LiteralPath (Join-Path $publish 'ShadowAgent.dll')) -and (Test-Path -LiteralPath (Join-Path $trayPublish 'ShadowTray.dll'))

# Everything the installer writes on any stream, or the error it stops with, as text.
function Invoke-Installer([scriptblock] $Call) {
    $out = try { & $Call *>&1 | Out-String } catch { "ERROR: $($_.Exception.Message)" }
    return $out
}

# The -WhatIf plan ("What if: ..." lines) of a script run in a child process of the same
# PowerShell: those lines go to the host, which in this process no redirection captures.
# The empty pipe closes its stdin: install-agent.ps1 takes piped lines, so it would wait for the
# end of an stdin inherited from whatever runs these tests, for ever if that stays open.
function Invoke-Plan([string] $Script, [string[]] $Arguments) {
    $exe = (Get-Process -Id $PID).Path
    $out = @() | & $exe -NoProfile -NonInteractive -File $Script @Arguments 2>&1 | Out-String
    return "$out`nEXIT $LASTEXITCODE"
}

# One plan line names both the operation and the target. Literal text, any order: the
# "What if" sentence around them is localised (PowerShell 7 on a non-English Windows).
function Test-PlanLine([string] $Plan, [string] $Operation, [string] $Target) {
    return [bool](@($Plan -split "`n" | Where-Object { $_.Contains($Operation) -and $_.Contains($Target) }).Count)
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
    # A temporary install root, so an installation on this machine does not change the plan.
    $root = New-TempDir
    try {
        Test 'installer: piped token with -TokenFromStdin -WhatIf -Verbose runs and never prints it' {
            $out = Invoke-Installer { @($token, 'ignored') | & $installer -TokenFromStdin -SetToken -PiAddress 192.0.2.10 -PiPort 8700 -InstallRoot $root -WhatIf -Verbose }
            Assert ($out -match 'Dry run') $out
            Assert ($out -notmatch 'ERROR:') $out
            Assert ($out -notmatch [regex]::Escape($token)) 'token in output'
            Assert ($out -match 'ProgramData|ShadowAssistant\\agent') 'no data path in the plan'
        }

        Test 'installer -WhatIf: LocalService logon with an empty password, LSA right to the service SID, tray copied' {
            $out = Invoke-Plan $installer @('-PiAddress', '192.0.2.10', '-PiPort', '8700', '-InstallRoot', $root, '-WhatIf', '-NoStart')
            Assert ($out -match 'EXIT 0\s*$') $out
            Assert ($out -match 'sc\.exe (create|config) ShadowAgent .*obj= "NT AUTHORITY\\LocalService" password= ""') "no LocalService logon: $out"
            Assert ($out -notmatch 'obj= "NT SERVICE') 'virtual account still in the plan'
            Assert ($out -match 'sc\.exe sidtype ShadowAgent restricted') 'no restricted service SID'
            Assert ($out -match 'sc\.exe privs ShadowAgent SeShutdownPrivilege/SeChangeNotifyPrivilege') 'privileges changed'
            Assert (Test-PlanLine $out 'Grant account right SeShutdownPrivilege (LSA)' '"NT SERVICE\ShadowAgent"') 'LSA right not on the service SID'
            Assert ($out -match 'Copy the tray') 'tray not copied'
            Assert ($out -match [regex]::Escape((Join-Path $root 'current\ShadowTray.exe'))) 'installed tray path not shown'
        }

        Test 'installer -WhatIf -NoTray: no tray copy' {
            $out = Invoke-Plan $installer @('-PiAddress', '192.0.2.10', '-PiPort', '8700', '-InstallRoot', $root, '-NoTray', '-WhatIf', '-NoStart')
            Assert ($out -match 'EXIT 0\s*$') $out
            Assert ($out -match 'Copy .*agent\\publish') "service not copied: $out"
            Assert ($out -notmatch 'Copy the tray') 'tray copied with -NoTray'
        }

        Test 'installer: a missing tray publish, a tray of another version, a release without the tray are refused' {
            $empty = New-TempDir
            $other = New-TempDir
            try {
                $out = Invoke-Installer { & $installer -PiAddress 192.0.2.10 -PiPort 8700 -InstallRoot $root -TrayPublishDir $empty -WhatIf -NoStart }
                Assert ($out -match 'ERROR: Tray not published') $out
                # The tray publish with a ShadowTray.dll that has no product version.
                Copy-Item -Path (Join-Path $trayPublish '*') -Destination $other -Recurse
                Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'agent-common.ps1') -Destination (Join-Path $other 'ShadowTray.dll') -Force
                $out = Invoke-Installer { & $installer -PiAddress 192.0.2.10 -PiPort 8700 -InstallRoot $root -TrayPublishDir $other -WhatIf -NoStart }
                Assert ($out -match "ERROR: Tray version '' .* is not the service version") $out

                $version = (Get-Item -LiteralPath (Join-Path $publish 'ShadowAgent.dll')).VersionInfo.ProductVersion.Trim()
                New-Item -ItemType Directory -Path (Join-Path $root "releases\$version") -Force | Out-Null
                $out = Invoke-Installer { & $installer -PiAddress 192.0.2.10 -PiPort 8700 -InstallRoot $root -WhatIf -NoStart }
                Assert ($out -match 'ERROR: Release .* is installed without the tray') $out
                $out = Invoke-Plan $installer @('-PiAddress', '192.0.2.10', '-PiPort', '8700', '-InstallRoot', $root, '-Force', '-WhatIf', '-NoStart')
                Assert ($out -match 'EXIT 0\s*$') $out
                Assert ($out -match 'Copy the tray') 'tray not copied with -Force'
            }
            finally { Remove-Item -LiteralPath $empty, $other -Recurse -Force }
        }

        Test 'installer: a re-run that keeps an installed release with its tray needs no tray publish' {
            $empty = New-TempDir
            try {
                $version = (Get-Item -LiteralPath (Join-Path $publish 'ShadowAgent.dll')).VersionInfo.ProductVersion.Trim()
                $kept = Join-Path $root "releases\$version"
                New-Item -ItemType Directory -Path $kept -Force | Out-Null
                [IO.File]::WriteAllBytes((Join-Path $kept 'ShadowTray.exe'), [byte[]](1))
                $out = Invoke-Plan $installer @('-PiAddress', '192.0.2.10', '-PiPort', '8700', '-InstallRoot', $root, '-TrayPublishDir', $empty, '-WhatIf', '-NoStart')
                Assert ($out -match 'EXIT 0\s*$') $out
                Assert ($out -match 'already installed') "release not kept: $out"
                Assert ($out -notmatch 'Copy the tray') 'tray copied into a kept release'
            }
            finally { Remove-Item -LiteralPath $empty -Recurse -Force }
        }

        Test 'running tray: none runs from a folder that holds no tray' {
            Assert (@(Get-TrayProcessesIn @($root)).Count -eq 0) 'a tray reported in an empty install root'
        }
    }
    finally { Remove-Item -LiteralPath $root -Recurse -Force }
}
else {
    Write-Output "skip installer -WhatIf runs: $publish or $trayPublish is not published (dotnet publish src\ShadowAgent -c Release -o publish; dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish)"
}

Test 'uninstaller -WhatIf: the LSA right is removed from the service SID' {
    $out = Invoke-Plan $uninstaller @('-WhatIf')
    Assert ($out -match 'EXIT 0\s*$') $out
    Assert (Test-PlanLine $out 'Remove account right SeShutdownPrivilege (LSA)' '"NT SERVICE\ShadowAgent"') $out
}

if ($script:failed) { Write-Output "$script:failed test(s) failed"; exit 1 }
Write-Output 'all passed'
