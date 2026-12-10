<#
.SYNOPSIS
    First install of a signed PC release (docs/13 6.4 "First install", T12.6): the service, the
    tray, the updater's public key and scheduled task, and the tray's sign-in task.

.DESCRIPTION
    Runs from the repository clone (not from a package): its trust root is the repository's
    deploy\windows\pc-release.pub. Must run elevated; -WhatIf runs without elevation, downloads
    and verifies the release into a temporary folder, runs every step with -WhatIf and changes
    nothing on the machine.

    Steps, in this order:
      1. Read the public key deploy\windows\pc-release.pub (next to this script). Missing or not
         exactly one P-256 public key: stop, nothing is installed.
      2. Write the owner and ACL of the data root (8.3) and of updater\ (Administrators and
         SYSTEM only) whole, creating them when missing; a link or junction there is refused.
         One that already exists is used only when it is safe: owner Administrators or SYSTEM
         and no entry letting another account (a user, Users, Everyone, ...) write, delete,
         change its ACL or take it over; otherwise stop before anything is written (remove the
         folder and run this again). The service's own grants (install-agent.ps1) are fine.
         Hold the updater's lock, so the updater task cannot run while this installs, and
         refuse when an interrupted update run left updater\pending (run update-pc.ps1 -Now
         first, or check "current" and remove it by hand).
      3. Pick the release: -Version X.Y.Z, or the newest published pc-v<X.Y>.<n> of -Version X.Y
         (default: the X.Y in the repository's VERSION).
      4. Download SHA256SUMS, SHA256SUMS.sig and the package into a new updater\install-<id>\
         (a dry run: a temporary folder, Administrators and SYSTEM only when elevated) and
         verify them with the same code the updater uses (pc-release-common.ps1): signature
         first, then the SHA-256, then the package's VERSION and layout. Any mismatch: stop,
         nothing is installed. Leftover install folders are removed without following links,
         and only when every folder in them is safe as above (else: stop, remove it by hand).
      5. Check the tray task's prerequisites: the package's scripts\install-core-task.ps1
         -WhatIf on the package's tray (Node.js, the repository, the built Core), so a missing
         one stops the install before the service is touched. Not with -NoCoreTask.
      6. Run the package's scripts\install-agent.ps1 with -PublishDir <package>\service and
         -TrayPublishDir <package>\tray (absolute paths), and the Pi address, port and token
         options given here. It installs releases\<version>\, "current", the service, the ACLs,
         agent.json, the token and health.json, and starts the service.
      7. Copy the package's scripts\ into releases\<version>\scripts\ (the updater and what it
         needs; install-agent.ps1 copies only the service and the tray).
      8. Write the public key to updater\pc-release.pub (Administrators and SYSTEM only), where
         the updater reads it.
      9. Copy deploy\windows\update-launcher.ps1 (next to this script, not from the package) to
         <install root>\update-launcher.ps1, set its ACL (Administrators and SYSTEM full, users
         read) and check its ACL and content; a link there is refused. Then register the
         scheduled task "\ShadowAssistant\Shadow Assistant PC update" (replacing one there,
         also an older one with an -EncodedCommand): SYSTEM, daily (a missed run starts when the PC
         is next on; no start-up trigger, T12.7f), powershell.exe -File <install root>\update-launcher.ps1 (current's updater,
         else the newest release's). Re-running this with -Version <installed X.Y.Z>
         -NoCoreTask re-registers the task and rewrites the launcher.
     10. Run the package's scripts\install-core-task.ps1 -Force with -RepoRoot <this repository>
         and -TrayPath <install root>\current\ShadowTray.exe (the tray's sign-in task, for the
         account running this script). Not with -NoCoreTask.

    A later update of the same X.Y is the updater's job (update-pc.ps1); a new X.Y series is
    installed by running this script again (-Version X.Y). User steps: docs/05 section 8
    "First install from a release (T12.6)".

.PARAMETER Version
    X.Y: the newest pc-v<X.Y>.<n>. X.Y.Z: exactly pc-v<X.Y.Z>. Default: X.Y from VERSION.
.PARAMETER Source
    A folder laid out like the GitHub releases instead of GitHub (pc-release-common.ps1:
    releases.json and <tag>\<asset>): an offline install or the tests. Verified the same way.
.PARAMETER PiAddress
    Passed to install-agent.ps1 (required there on the first install).
.PARAMETER PiPort
    Passed to install-agent.ps1.
.PARAMETER TokenFile
    Passed to install-agent.ps1 (otherwise it asks for the token when there is none).
.PARAMETER SetToken
    Passed to install-agent.ps1: ask for a new token even if one is stored.
.PARAMETER Force
    Passed to install-agent.ps1: overwrite an installed releases\<version>\ (exit the tray first).
.PARAMETER RepoRoot
    Passed to install-core-task.ps1. Default: the repository this script is in.
.PARAMETER NodePath
    Passed to install-core-task.ps1 when given.
.PARAMETER LogDir
    Passed to install-core-task.ps1 when given.
.PARAMETER NoCoreTask
    Leave the tray's sign-in task alone (e.g. when the elevated account is not the account that
    signs in; run install-core-task.ps1 -Force from that account's own PowerShell instead).
.PARAMETER InstallRoot
    Tests only (SHADOW_UPDATE_TEST=1): instead of C:\Program Files\ShadowAssistant.
.PARAMETER DataRoot
    Tests only: instead of %ProgramData%\ShadowAssistant (updater\ only; install-agent.ps1
    always uses %ProgramData%).
.PARAMETER PublicKey
    Tests only: instead of deploy\windows\pc-release.pub.
.PARAMETER Platform
    Tests only: replaces the elevation check, the ACL reads and writes, the two install scripts
    and the task registration (a hashtable of script blocks; see $hooks below).

.EXAMPLE
    .\install-pc.ps1 -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf
.EXAMPLE
    .\install-pc.ps1 -PiAddress 192.0.2.10 -PiPort 8700
.EXAMPLE
    .\install-pc.ps1 -Version 0.3
#>
#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string] $Version,
    [string] $Source,
    [string] $PiAddress,
    [ValidateRange(1, 65535)] [int] $PiPort,
    [string] $TokenFile,
    [switch] $SetToken,
    [switch] $Force,
    [string] $RepoRoot,
    [string] $NodePath,
    [string] $LogDir,
    [switch] $NoCoreTask,
    [string] $InstallRoot,
    [string] $DataRoot,
    [string] $PublicKey,
    [hashtable] $Platform
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')
. (Join-Path $PSScriptRoot 'pc-release-common.ps1')

# ------------------------------------------------------------------ options

$testOptions = @('InstallRoot', 'DataRoot', 'PublicKey', 'Platform') | Where-Object { $PSBoundParameters.ContainsKey($_) }
if ($testOptions -and $env:SHADOW_UPDATE_TEST -ne '1') {
    Write-Host "install-pc: -$(@($testOptions)[0]) is for the deploy tests only (SHADOW_UPDATE_TEST=1)"
    exit 2
}
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
if (-not $RepoRoot) { $RepoRoot = $repo }
$RepoRoot = [IO.Path]::GetFullPath($RepoRoot).TrimEnd('\')
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramFiles 'ShadowAssistant' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
if (-not $DataRoot) { $DataRoot = Join-Path $env:ProgramData 'ShadowAssistant' }
$DataRoot = [IO.Path]::GetFullPath($DataRoot).TrimEnd('\')
if (-not $PublicKey) { $PublicKey = Join-Path $PSScriptRoot 'pc-release.pub' }
$PublicKey = [IO.Path]::GetFullPath($PublicKey)

if (-not $Version) {
    $versionFile = Join-Path $repo 'VERSION'
    if (-not (Test-Path -LiteralPath $versionFile -PathType Leaf)) { throw "No -Version and no $versionFile." }
    $Version = ([IO.File]::ReadAllText($versionFile)).Trim()
}
if ($Version -match '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$') { $series = $Version; $exact = $null }
elseif ($Version -match $PcVersionPattern) { $series = $null; $exact = $Version }
else { throw "-Version must be X.Y or X.Y.Z (got '$Version')." }

$dryRun = [bool]$WhatIfPreference
$stateDir = Join-Path $DataRoot 'updater'
$installedKey = Join-Path $stateDir 'pc-release.pub'
$pendingFile = Join-Path $stateDir 'pending'
$serviceSid = Get-ServiceSid $ServiceName
$adminOnly = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
$releaseSource = New-PcReleaseSource $Source

# Everything that changes the system outside the two roots. Tests replace entries (-Platform).
$hooks = @{
    IsElevated      = { Test-Elevated }
    ReadAcl         = { param([string] $Path) Get-Acl -LiteralPath $Path }
    SetFolderAcl    = { param([string] $Path, [object[]] $Grants) Set-FolderAcl -Path $Path -Grants $Grants }
    SetFileAcl      = { param([string] $Path, [object[]] $Grants) Set-FileAcl -Path $Path -Grants $Grants }
    # A new folder that is Administrators and SYSTEM only from the moment it exists (an elevated
    # dry run unpacks into it: the user's own unelevated processes must not change what runs).
    NewPrivateDir   = { param([string] $Path) New-PrivateDirectory $Path }
    # The data root when it is missing: created Administrators and SYSTEM only in one call; one
    # there already is left as it is (the caller checks it either way before writing its ACL).
    NewDataRoot     = { param([string] $Path) New-PrivateDirectoryIfMissing $Path }
    InstallAgent    = { param([string] $Script, [hashtable] $Arguments) & $Script @Arguments }
    InstallCoreTask = { param([string] $Script, [hashtable] $Arguments) & $Script @Arguments }
    RegisterTask    = { param([string] $Name, [string] $Path, $Task) Register-ScheduledTask -TaskName $Name -TaskPath $Path -InputObject $Task -Force | Out-Null }
}
if ($Platform) {
    foreach ($k in $Platform.Keys) {
        if (-not $hooks.ContainsKey($k)) { Write-Host "install-pc: unknown -Platform entry '$k'"; exit 2 }
        $hooks[$k] = $Platform[$k]
    }
}

$elevated = [bool](& $hooks.IsElevated)
if (-not $elevated) {
    if ($dryRun) { Write-Warning 'Not elevated: fine for -WhatIf; a real run must be started as administrator.' }
    else { throw 'Run this script from an elevated PowerShell (Run as administrator), or add -WhatIf for a dry run.' }
}

# ------------------------------------------------------------------ folder helpers

function Test-ReparsePoint([string] $Path) {
    return (Test-Path -LiteralPath $Path) -and [bool]((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
}

# Accounts whose entries in a folder's ACL are never a reason to refuse it: Administrators,
# SYSTEM, the service (install-agent.ps1 grants it parts of the data root), CREATOR OWNER (an
# entry for whoever creates a child, which needs a write right of its own) and TrustedInstaller.
$trustedSids = @($AdminsSid, $SystemSid, $serviceSid, 'S-1-3-0', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
# Rights that let an account change a folder's content or who may: create files or folders in it
# (WriteData, AppendData), delete or rename it or its children (Delete, DeleteSubdirectoriesAndFiles),
# change its ACL or take it over (ChangePermissions, TakeOwnership), and the generic GENERIC_ALL and
# GENERIC_WRITE an inheritable entry may carry.
$unsafeRights = 0x2 -bor 0x4 -bor 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000

# Why a folder with $Acl is not safe to use or delete with administrator rights, or $null: its
# owner is not Administrators or SYSTEM (the owner can always rewrite the ACL), or an allow entry
# (explicit or inherited, for the folder or only for its children) gives an account outside
# $trustedSids one of $unsafeRights. Pure. Such an account could, between a check and a write,
# swap the folder or a child for a junction, so the folder is refused rather than taken over.
function Get-UnsafeFolderReason($Acl) {
    $owner = $Acl.GetOwner([Security.Principal.SecurityIdentifier])
    if ($null -eq $owner -or @($AdminsSid, $SystemSid) -notcontains $owner.Value) { return "its owner is $owner, not Administrators or SYSTEM" }
    foreach ($rule in $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne 'Allow') { continue }
        $sid = $rule.IdentityReference.Value
        if ($trustedSids -contains $sid) { continue }
        if ([int]$rule.FileSystemRights -band $unsafeRights) { return "$sid may change it ($($rule.FileSystemRights))" }
    }
    return $null
}

# Stops (nothing written) when the existing folder $Path is not safe (Get-UnsafeFolderReason).
function Assert-SafeExistingFolder([string] $Path) {
    $why = Get-UnsafeFolderReason (& $hooks.ReadAcl $Path)
    if ($why) {
        throw "$Path already exists and is not safe to use: $why. Remove the folder (after checking what is in it) and run this again. Nothing is installed."
    }
}

# Why the leftover $Path may not be deleted here, or $null: a folder in it, or a link or junction
# in it (file or folder; checked itself, its target is never entered: Get-Acl reads a link's own
# security descriptor, and the link is removed as a link), is not safe (Get-UnsafeFolderReason),
# so its owner or an account it grants could swap a subfolder for a junction, or repoint a link,
# while the tree is deleted.
function Get-UnsafeTreeReason([string] $Path) {
    $isLink = [IO.FileAttributes]::ReparsePoint
    $pending = New-Object Collections.Generic.Queue[string]
    $pending.Enqueue($Path)
    while ($pending.Count) {
        $dir = $pending.Dequeue()
        $item = Get-Item -LiteralPath $dir -Force
        $link = [bool]($item.Attributes -band $isLink)
        if (-not $item.PSIsContainer -and -not $link) { continue }
        $why = Get-UnsafeFolderReason (& $hooks.ReadAcl $dir)
        if ($why) { return "$dir`: $why" }
        if ($link) { continue }
        foreach ($child in ([IO.DirectoryInfo]$dir).GetFileSystemInfos()) {
            if ($child.Attributes -band ([IO.FileAttributes]::Directory -bor $isLink)) { $pending.Enqueue($child.FullName) }
        }
    }
    return $null
}

# Deletes $Path and everything under it without following a link or junction anywhere in it
# (Remove-Item -Recurse follows a junction on Windows PowerShell 5.1 and deletes its target's
# content): a link is removed itself, its target is never entered.
function Remove-TreeNoFollow([string] $Path) {
    $WhatIfPreference = $false
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    if (-not $item) { return }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        if ($item.PSIsContainer) { [IO.Directory]::Delete($item.FullName, $false) } else { [IO.File]::Delete($item.FullName) }
        return
    }
    if ($item.PSIsContainer) {
        foreach ($child in ([IO.DirectoryInfo]$item.FullName).GetFileSystemInfos()) { Remove-TreeNoFollow $child.FullName }
        [IO.Directory]::Delete($item.FullName, $false)
    }
    else {
        $item.Attributes = [IO.FileAttributes]::Normal
        [IO.File]::Delete($item.FullName)
    }
}

# Creates $Path with owner Administrators and an Administrators + SYSTEM only ACL in the same
# call (no moment with the inherited ACL of the user's temp folder). Needs elevation.
function New-PrivateDirectory([string] $Path) {
    New-DirectoryWithAdminAcl $Path
    $why = Get-AclMismatch (Get-Acl -LiteralPath $Path) $adminOnly
    if ($why) { throw "$Path was not created Administrators and SYSTEM only ($why); stopping." }
}

# The create call itself: owner Administrators, Administrators + SYSTEM only. A folder already
# at $Path is left as it is (no error): callers check what they got.
function New-DirectoryWithAdminAcl([string] $Path) {
    $security = New-ExactAcl -Grants $adminOnly -Directory
    $ext = 'System.IO.FileSystemAclExtensions' -as [type]
    if ($ext -and $ext.GetMethod('CreateDirectory')) { [void]$ext::CreateDirectory($security, $Path) }
    else { [void][IO.Directory]::CreateDirectory($Path, $security) }
}

# $Path made as New-DirectoryWithAdminAcl when it is missing; one there already (also one that
# appears between the look and the create) is left as it is. Not a safety check by itself: the
# caller runs the reparse and Assert-SafeExistingFolder checks on $Path afterwards, whatever
# happened here, so there is no "missing, so not checked" path.
function New-PrivateDirectoryIfMissing([string] $Path) {
    if (Test-Path -LiteralPath $Path) { return }
    try { New-DirectoryWithAdminAcl $Path }
    catch { if (-not (Test-Path -LiteralPath $Path)) { throw } }
}

# ------------------------------------------------------------------ 1. the trust root

# Read first: without a usable key nothing is downloaded, let alone installed.
if (-not (Test-Path -LiteralPath $PublicKey -PathType Leaf)) {
    throw "The public key $PublicKey is missing: add the PC release public key to the repository first (docs/05 section 8, 'Signing key'). Nothing is installed."
}
try { [void](ConvertFrom-PcPublicKeyPem ([IO.File]::ReadAllText($PublicKey))) }
catch { throw "The public key $PublicKey is not usable ($($_.Exception.Message)). Nothing is installed." }
$keyBytes = [IO.File]::ReadAllBytes($PublicKey)

# ------------------------------------------------------------------ the updater's task

# The task object (not registered here). Its command line is Get-PcUpdaterTaskArguments: the
# launcher in the install root (update-launcher.ps1), which runs the updater of "current", else
# of the newest release folder, so a run killed half-way through switching "current" still
# reaches an updater that finishes it.
function New-UpdaterTask {
    $exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $exe -Argument (Get-PcUpdaterTaskArguments $InstallRoot) -WorkingDirectory $env:SystemRoot
    $daily = New-ScheduledTaskTrigger -Daily -At '04:00'
    $daily.RandomDelay = 'PT1H'
    # No start-up trigger (T12.7f): Norton's Behavioral Protection blocked the launcher as a
    # start-up item. StartWhenAvailable still runs a missed daily run once the PC is on.
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
    $description = 'Shadow Assistant PC updater (update-pc.ps1 -Scheduled). Installed by deploy/windows/install-pc.ps1.'
    return New-ScheduledTask -Action $action -Trigger @($daily) -Principal $principal -Settings $settings -Description $description
}

# ------------------------------------------------------------------ steps 4 and 5

# Picks the release, downloads it into $Work\download and verifies and unpacks it into
# $Work\package. Returns @{ Version; Package = <path of shadow-pc-<version>\> }. Throws (nothing
# installed) when it is not there or does not verify. Runs with -WhatIf off: in a dry run it
# writes only to the temporary $Work (New-Item, Copy-Item would otherwise skip and the
# verification could not run).
function Get-VerifiedRelease([string] $Work) {
    $WhatIfPreference = $false
    $chosen = $exact
    if (-not $chosen) {
        $versions = Get-PcReleaseVersions $releaseSource $Work
        if ($null -eq $versions) { throw "The release list could not be fetched from $(Format-PcReleaseSource $releaseSource) (offline, rate limit or outage). Nothing is installed." }
        $chosen = (Select-PcRelease $versions $series -1 @()).Version
        if (-not $chosen) { throw "No published pc-v$series.<n> release in $(Format-PcReleaseSource $releaseSource). Nothing is installed." }
    }
    Write-Host "Release      : pc-v$chosen ($(Format-PcReleaseSource $releaseSource))"
    Write-Host "Public key   : $PublicKey"
    Write-Host "Install root : $InstallRoot"
    $download = Join-Path $Work 'download'
    New-Item -ItemType Directory -Path $download | Out-Null
    $zip = Get-PcVerifiedPackage $releaseSource $chosen $download $PublicKey
    if (-not $zip) { throw "pc-v$chosen`: an asset is not available (offline, not published or still uploading). Nothing is installed." }
    $root = Expand-PcPackage $zip $chosen (Join-Path $Work 'package')
    Write-Host "Verified     : pc-v$chosen (signature, SHA-256, VERSION, layout)"
    return @{ Version = $chosen; Package = $root }
}

# ------------------------------------------------------------------ main

$lock = $null
$work = $null
try {
    # -------------------------------------------------------------- 2, 3. state folder and lock
    if ($dryRun) {
        # Nothing is written under the data root: the release is fetched and checked in a
        # temporary folder, so the dry run still shows that it verifies.
        # Elevated, the package's install-agent.ps1 runs with administrator rights even as a
        # dry run, so it is unpacked where the user's unelevated processes cannot change it.
        $work = Join-Path ([IO.Path]::GetTempPath()) ('shadow-install-pc-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
        if ($elevated) { & $hooks.NewPrivateDir $work }
        else { New-Item -ItemType Directory -Path $work -WhatIf:$false | Out-Null }
        $hasPending = $false
        try { $hasPending = [bool](Test-Path -LiteralPath $pendingFile -PathType Leaf) } catch { $hasPending = $false }
        if ($hasPending) { Write-Warning "$pendingFile exists: a real run stops there (run update-pc.ps1 -Now first)." }
        foreach ($p in @($DataRoot, $stateDir)) {
            $why = $null
            try { if (Test-Path -LiteralPath $p) { $why = Get-UnsafeFolderReason (& $hooks.ReadAcl $p) } } catch { $why = $null }
            if ($why) { Write-Warning "$p is not safe to use ($why): a real run stops there." }
        }
    }
    else {
        # The data root and updater\ get their owner and ACL written whole every time. One that
        # exists already is used only when no non-administrator can change it (owner and ACL, see
        # Get-UnsafeFolderReason): one a user made before the install is refused, not taken over,
        # since that user could swap it for a junction between this check and the ACL write. A
        # link or junction is refused, never followed. All checked before anything is written.
        $checkReparse = {
            foreach ($p in @($DataRoot, $stateDir) + @('lock', 'pending', 'pc-release.pub' | ForEach-Object { Join-Path $stateDir $_ })) {
                if (Test-ReparsePoint $p) { throw "$p is a link or junction; refusing (remove it after checking it). Nothing is installed." }
            }
        }
        # The data root is never "missing, so not checked": made Administrators and SYSTEM only
        # in the create call when it is not there, then checked (link, owner, ACL) whether it was
        # made here or found, before its ACL is written. A user who creates it, or a junction
        # there, between the look and the create (users may create folders in %ProgramData%)
        # leaves a folder the check refuses; an admin-owned one no user can change or rename.
        & $checkReparse
        if (Test-Path -LiteralPath $stateDir) { Assert-SafeExistingFolder $stateDir }
        & $hooks.NewDataRoot $DataRoot
        & $checkReparse
        Assert-SafeExistingFolder $DataRoot
        & $hooks.SetFolderAcl $DataRoot (Get-DataRootGrants $serviceSid)
        & $checkReparse
        if (Test-Path -LiteralPath $stateDir) { Assert-SafeExistingFolder $stateDir }
        else { New-Item -ItemType Directory -Path $stateDir | Out-Null }
        & $hooks.SetFolderAcl $stateDir $adminOnly
        try {
            $lock = [IO.File]::Open((Join-Path $stateDir 'lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        }
        catch [IO.IOException] {
            throw 'An update run is in progress (the updater holds its lock); run this again in a few minutes. Nothing is installed.'
        }
        # Checked under the lock: an updater run that ended just before cannot leave one unseen.
        if (Test-Path -LiteralPath $pendingFile) {
            throw "$pendingFile exists: an update run was interrupted. Run `"$InstallRoot\current\scripts\update-pc.ps1`" -Now (it finishes or rolls it back), or check $InstallRoot\current by hand and remove the file. Nothing is installed."
        }
        # Leftovers of an interrupted install: removed without following links, and only when
        # every folder in them is safe (Get-UnsafeTreeReason); all are checked before any is
        # removed. Then a new folder, owner Administrators and Administrators + SYSTEM only from
        # its creation, so a leftover of this run passes the check next time.
        $leftovers = @(Get-ChildItem -LiteralPath $stateDir -Force -Filter 'install*')
        foreach ($old in $leftovers) {
            $why = Get-UnsafeTreeReason $old.FullName
            if ($why) {
                throw "$($old.FullName) was left by an earlier install and is not safe to delete with administrator rights ($why). Check it and remove it by hand, then run this again. Nothing is installed."
            }
        }
        foreach ($old in $leftovers) { Remove-TreeNoFollow $old.FullName }
        $work = Join-Path $stateDir ('install-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
        & $hooks.NewPrivateDir $work
    }

    # -------------------------------------------------------------- 4, 5. pick, download, verify
    $picked = Get-VerifiedRelease $work
    $target = $picked.Version
    $pkg = $picked.Package
    if ($dryRun) { Write-Output "Dry run (-WhatIf): pc-v$target was downloaded and verified in a temporary folder; the steps below change nothing." }

    # Before anything is installed: the tray task's own checks (Node.js, the repository, the
    # built Core), as a dry run on the package's tray, so a missing prerequisite stops here and
    # not after the service is installed.
    if (-not $NoCoreTask) {
        $coreArgs = @{ RepoRoot = $RepoRoot; Force = $true }
        if ($NodePath) { $coreArgs.NodePath = $NodePath }
        if ($LogDir) { $coreArgs.LogDir = $LogDir }
        $check = $coreArgs.Clone()
        $check.TrayPath = Join-Path $pkg 'tray\ShadowTray.exe'
        $check.WhatIf = $true
        $check.NoShortcut = $true
        Write-Output 'Tray task    : checking (install-core-task.ps1 -WhatIf on the package)'
        & $hooks.InstallCoreTask (Join-Path $pkg 'scripts\install-core-task.ps1') $check
    }

    # -------------------------------------------------------------- 6. service and tray
    $agentArgs = @{
        PublishDir     = Join-Path $pkg 'service'
        TrayPublishDir = Join-Path $pkg 'tray'
        InstallRoot    = $InstallRoot
        WhatIf         = $dryRun
    }
    if ($PiAddress) { $agentArgs.PiAddress = $PiAddress }
    if ($PiPort) { $agentArgs.PiPort = $PiPort }
    if ($TokenFile) { $agentArgs.TokenFile = [IO.Path]::GetFullPath($TokenFile) }
    if ($SetToken) { $agentArgs.SetToken = $true }
    if ($Force) { $agentArgs.Force = $true }
    & $hooks.InstallAgent (Join-Path $pkg 'scripts\install-agent.ps1') $agentArgs

    # -------------------------------------------------------------- 7. the release's scripts
    $release = Join-Path (Join-Path $InstallRoot 'releases') $target
    if (-not $dryRun -and -not (Test-Path -LiteralPath (Join-Path $release "$ServiceName.exe") -PathType Leaf)) {
        throw "install-agent.ps1 did not install $release (the service's version is not $target?); the updater task is not registered."
    }
    $scripts = Join-Path $release 'scripts'
    if ($PSCmdlet.ShouldProcess($scripts, "Copy the release's scripts (the updater)")) {
        if (Test-Path -LiteralPath $scripts) { Remove-Item -LiteralPath $scripts -Recurse -Force }
        Copy-Item -LiteralPath (Join-Path $pkg 'scripts') -Destination $scripts -Recurse
    }

    # -------------------------------------------------------------- 8. public key
    if ($PSCmdlet.ShouldProcess($installedKey, "Write the public key from $PublicKey (Administrators and SYSTEM only)")) {
        Write-FileAtomic $installedKey $keyBytes
        & $hooks.SetFileAcl $installedKey $adminOnly
    }

    # -------------------------------------------------------------- 9. launcher, updater task
    # The launcher comes from this repository, like the public key: packages published before it
    # existed have none, and the task must not depend on what a package brings. The updater
    # does not rewrite it (only this script does), so a SYSTEM run never changes what the task
    # starts next time.
    $launcherSource = Join-Path $PSScriptRoot $PcUpdateLauncherName
    $launcher = Join-Path $InstallRoot $PcUpdateLauncherName
    if (-not (Test-Path -LiteralPath $launcherSource -PathType Leaf)) { throw "$launcherSource is missing; the updater task is not registered." }
    $launcherBytes = [IO.File]::ReadAllBytes($launcherSource)
    if ($PSCmdlet.ShouldProcess($launcher, "Write the updater task's launcher from $launcherSource (Administrators and SYSTEM write, users read)")) {
        if (Test-ReparsePoint $launcher) { throw "$launcher is a link; refusing (remove it after checking it). The updater task is not registered." }
        Write-FileAtomic $launcher $launcherBytes
        & $hooks.SetFileAcl $launcher (Get-PcUpdateLauncherGrants)
        if ((Get-PcFileSha256 $launcher) -ne (Get-PcFileSha256 $launcherSource)) {
            throw "$launcher does not hold what was written; the updater task is not registered."
        }
    }
    $task = New-UpdaterTask
    Write-Output "Updater task : $UpdaterTaskPath$UpdaterTaskName (SYSTEM, daily 04:00 + up to 1 h; a missed run starts when the PC is on)"
    if ($PSCmdlet.ShouldProcess("$UpdaterTaskPath$UpdaterTaskName", 'Register scheduled task (SYSTEM, update-launcher.ps1 -> update-pc.ps1 -Scheduled)')) {
        & $hooks.RegisterTask $UpdaterTaskName $UpdaterTaskPath $task
        Write-Output "Registered $UpdaterTaskPath$UpdaterTaskName."
    }

    # -------------------------------------------------------------- 10. tray sign-in task
    if ($NoCoreTask) {
        Write-Output 'Tray task    : left as it is (-NoCoreTask)'
    }
    else {
        $coreArgs.TrayPath = Join-Path $InstallRoot 'current\ShadowTray.exe'
        if ($dryRun) {
            # Checked above on the package's tray; current\ is not there before a real install.
            Write-Output "Tray task    : would run install-core-task.ps1 -Force -RepoRoot `"$RepoRoot`" -TrayPath `"$($coreArgs.TrayPath)`""
        }
        else {
            $coreArgs.WhatIf = $false
            & $hooks.InstallCoreTask (Join-Path $pkg 'scripts\install-core-task.ps1') $coreArgs
        }
    }
    if (-not $dryRun) { Write-Output "Installed pc-v$target. Updater log: $DataRoot\logs\updater.log" }
}
finally {
    if ($work -and (Test-Path -LiteralPath $work)) {
        try { Remove-TreeNoFollow $work } catch { Write-Warning "could not remove $work`: $($_.Exception.Message)" }
    }
    if ($lock) { $lock.Dispose() }
}
