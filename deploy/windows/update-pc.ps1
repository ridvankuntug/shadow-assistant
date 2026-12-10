<#
.SYNOPSIS
    The PC updater (docs/13 6.4, T12.5): installs the newest PC release (service + tray) of the
    installed X.Y series, checks that it starts, and rolls it back when it does not.

.DESCRIPTION
    Installed with every release as releases\<version>\scripts\update-pc.ps1 and run as SYSTEM
    by the scheduled task "\ShadowAssistant\Shadow Assistant PC update" (install-pc.ps1, T12.6:
    daily; a missed run starts when the PC is on) through the "current" junction, so each release brings
    its own updater. User steps: docs/05 section 8 "Automatic updates (T12.5)".

        update-pc.ps1 -Check       show what would be installed; changes nothing
        update-pc.ps1 -DryRun      download and verify the update; installs nothing
        update-pc.ps1 -Now         update now
        update-pc.ps1 -Scheduled   what the task runs: -Now, unless automatic updates are off
        update-pc.ps1 -Disable     turn automatic updates off (-Scheduled then does nothing)
        update-pc.ps1 -Enable      turn them on again

    Must run elevated (or as SYSTEM). A run (-Now / -Scheduled):
      1. One run at a time (lock file). A run killed between the switch and the health check
         left a "pending" file: this run rolls it back first.
      2. The installed version is the name of the release folder "current" points to (what
         install-agent.ps1 named it: the service's version). Only pc-v<X.Y>.<n> of the same X.Y
         with a larger <n> count (a local build X.Y: every <n>); a new X.Y series is installed
         by hand (install-pc.ps1). Versions in the failed list are skipped.
      3. Needs the service running and health.json reporting the installed version (written by
         the service after its start-up checks); otherwise it does not update (it could not tell
         a bad release from a bad setup).
      4. Downloads SHA256SUMS and SHA256SUMS.sig, verifies the ECDSA P-256 signature with
         %ProgramData%\ShadowAssistant\updater\pc-release.pub FIRST, then the package's SHA-256
         and its VERSION. The public key is never taken from a package. Any mismatch: nothing
         is installed.
      5. Sets the 8.3 ACL of the installation root, unpacks into releases\<version>\ (service,
         tray, scripts\), clears health.json, stops the service (it says goodbye to the Core),
         points "current" at the new release and starts the service. When starting it fails
         (e.g. "access denied" while the antivirus still scans the new, unsigned executable), it
         is tried again after 5, 10, 20, 40 and 60 s (6 attempts, at most 135 s of waiting);
         only when every attempt fails does step 7 follow.
      6. Health check: within 60 s the service runs and health.json holds the new version and
         started:true. The Pi need not be reachable. A service that started but fails the health
         check is not started again: step 7 follows at once.
      7. On failure: the version goes into updater\failed (never tried again), "current" goes
         back, the service is started and must report the previous version; an event-log entry
         (Application, source ShadowAgent, warning 1101).
      8. Keeps "current" and the two newest other releases (the previous one always); never
         deletes a folder a tray runs from. A running tray is never stopped.
    Offline, GitHub down or rate-limited, assets not uploaded yet: one log line, exit 0; the
    next run tries again. Log: %ProgramData%\ShadowAssistant\logs\updater.log.

    Exit codes: 0 done or nothing to do, 1 failed or rolled back, 2 wrong use.

.PARAMETER InstallRoot
    Tests only (SHADOW_UPDATE_TEST=1): instead of C:\Program Files\ShadowAssistant.
.PARAMETER DataRoot
    Tests only: instead of %ProgramData%\ShadowAssistant.
.PARAMETER Source
    Tests only: a folder laid out like the GitHub releases (pc-release-common.ps1).
.PARAMETER Platform
    Tests only: replaces the service, event log, ACL and process calls (a hashtable of script
    blocks; see $hooks below), including the wait between service start attempts (Sleep).
.PARAMETER HealthTimeoutSeconds
    Tests only: instead of 60.

.EXAMPLE
    & "$env:ProgramFiles\ShadowAssistant\current\scripts\update-pc.ps1" -Check
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
    [switch] $Check,
    [switch] $DryRun,
    [switch] $Now,
    [switch] $Scheduled,
    [switch] $Disable,
    [switch] $Enable,
    [string] $InstallRoot,
    [string] $DataRoot,
    [string] $Source,
    [hashtable] $Platform,
    [ValidateRange(1, 600)] [int] $HealthTimeoutSeconds = 60
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')
. (Join-Path $PSScriptRoot 'pc-release-common.ps1')

$KeepReleases = 3          # current + two previous (docs/13 6.4)
$EventUpdated = 1100
$EventRolledBack = 1101
$EventFailed = 1102
# Waits before attempts 2..6 to start the service on the new release (step 5). Right after an
# update the antivirus may still be scanning the new, unsigned executable (observed: up to about
# 50 s) and the service control manager then refuses the start ("access denied", event 7000);
# a later attempt succeeds. 135 s in all, far below the task's 2 h execution time limit
# (install-pc.ps1) together with the download and the 60 s health check.
$StartRetryDelays = @(5, 10, 20, 40, 60)

# ------------------------------------------------------------------ options

$modes = @(@{ Check = $Check; DryRun = $DryRun; Now = $Now; Scheduled = $Scheduled; Disable = $Disable; Enable = $Enable }.GetEnumerator() |
        Where-Object { $_.Value } | ForEach-Object { $_.Key })
if ($modes.Count -ne 1) {
    Write-Host 'update-pc: give exactly one of -Check, -DryRun, -Now, -Scheduled, -Disable, -Enable (Get-Help update-pc.ps1)'
    exit 2
}
$Mode = $modes[0]
$installing = $Mode -eq 'Now' -or $Mode -eq 'Scheduled'

$testOptions = @('InstallRoot', 'DataRoot', 'Source', 'Platform', 'HealthTimeoutSeconds') | Where-Object { $PSBoundParameters.ContainsKey($_) }
if ($testOptions -and $env:SHADOW_UPDATE_TEST -ne '1') {
    Write-Host "update-pc: -$(@($testOptions)[0]) is for the deploy tests only (SHADOW_UPDATE_TEST=1)"
    exit 2
}
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramFiles 'ShadowAssistant' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
if (-not $DataRoot) { $DataRoot = Join-Path $env:ProgramData 'ShadowAssistant' }
$DataRoot = [IO.Path]::GetFullPath($DataRoot).TrimEnd('\')

$releasesDir = Join-Path $InstallRoot 'releases'
$currentPath = Join-Path $InstallRoot 'current'
$stateDir = Join-Path $DataRoot 'updater'
$healthFile = Join-Path $DataRoot 'agent\health.json'
$logFile = Join-Path $DataRoot 'logs\updater.log'
$publicKey = Join-Path $stateDir 'pc-release.pub'
$failedFile = Join-Path $stateDir 'failed'
$pendingFile = Join-Path $stateDir 'pending'
$disabledFile = Join-Path $stateDir 'disabled'
$downloadDir = Join-Path $stateDir 'download'
$serviceSid = Get-ServiceSid $ServiceName
$adminOnly = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
$releaseSource = New-PcReleaseSource $Source

# Everything that reaches the system outside the two roots. Tests replace entries (-Platform).
$hooks = @{
    IsElevated      = { Test-Elevated }
    ServiceStatus   = { $s = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue; if ($s) { [string]$s.Status } else { $null } }
    StopService     = { Stop-Service -Name $ServiceName; (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)) }
    StartService    = { Start-Service -Name $ServiceName }
    Sleep           = { param([int] $Seconds) Start-Sleep -Seconds $Seconds }
    WriteEvent      = { param([string] $Type, [int] $Id, [string] $Message) [Diagnostics.EventLog]::WriteEntry($ServiceName, $Message, [Diagnostics.EventLogEntryType]$Type, $Id) }
    TrayProcessesIn = { param([string[]] $Folders) Get-TrayProcessesIn $Folders }
    AclProblem      = { param([string] $Path, [object[]] $Grants) Get-AclMismatch (Get-Acl -LiteralPath $Path) $Grants }
    SetFolderAcl    = { param([string] $Path, [object[]] $Grants) Set-FolderAcl -Path $Path -Grants $Grants }
}
if ($Platform) {
    foreach ($k in $Platform.Keys) {
        if (-not $hooks.ContainsKey($k)) { Write-Host "update-pc: unknown -Platform entry '$k'"; exit 2 }
        $hooks[$k] = $Platform[$k]
    }
}

# ------------------------------------------------------------------ log and exit

function Write-Log([string] $Message) {
    $line = "$([DateTime]::Now.ToString('yyyy-MM-dd HH:mm:ss')) update-pc: $Message"
    Write-Host "update-pc: $Message"
    try {
        if (Test-Path -LiteralPath (Split-Path $logFile)) {
            if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 1MB) {
                Move-Item -LiteralPath $logFile -Destination "$logFile.1" -Force
            }
            [IO.File]::AppendAllText($logFile, $line + "`r`n", [Text.UTF8Encoding]::new($false))
        }
    }
    catch { Write-Host "update-pc: (log file not written: $($_.Exception.Message))" }
}

function Write-UpdaterEvent([string] $Type, [int] $Id, [string] $Message) {
    try { & $hooks.WriteEvent $Type $Id $Message }
    catch { Write-Log "event log entry not written ($($_.Exception.Message)): $Message" }
}

# Ends the run from anywhere below with $Code (the lock is released in the finally at the end).
$script:exitCode = 0
function Exit-Run([int] $Code) {
    $script:exitCode = $Code
    throw 'update-pc:exit'
}

# ------------------------------------------------------------------ state folder

function Test-ReparsePoint([string] $Path) {
    return (Test-Path -LiteralPath $Path) -and [bool]((Get-Item -LiteralPath $Path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
}

# updater\ is Administrators and SYSTEM only (8.3): the service cannot clear the failed list or
# plant a pending rollback. A folder with any other entry is refused, not repaired, so its
# content is checked by hand first.
function Initialize-StateFolder {
    if (Test-ReparsePoint $stateDir) { throw "$stateDir is a link or junction; refusing" }
    if (-not (Test-Path -LiteralPath $stateDir)) {
        if (-not (Test-Path -LiteralPath $DataRoot -PathType Container)) {
            Write-Log "$DataRoot does not exist: the PC agent is not installed (install-pc.ps1)"
            Exit-Run 0
        }
        New-Item -ItemType Directory -Path $stateDir | Out-Null
        & $hooks.SetFolderAcl $stateDir $adminOnly
    }
    $why = & $hooks.AclProblem $stateDir $adminOnly
    if ($why) { throw "the ACL of $stateDir is not Administrators and SYSTEM only ($why); refusing. Check its files, then run install-pc.ps1 again" }
    foreach ($name in @('lock', 'failed', 'pending', 'disabled', 'pc-release.pub', 'download')) {
        if (Test-ReparsePoint (Join-Path $stateDir $name)) { throw "$stateDir\$name is a link or junction; refusing (remove it after checking it)" }
    }
}

$script:lock = $null
function Lock-Run {
    try {
        $script:lock = [IO.File]::Open((Join-Path $stateDir 'lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    }
    catch [IO.IOException] {
        Write-Log 'another update run is in progress; nothing to do'
        Exit-Run 0
    }
}

function Get-FailedVersions {
    if (-not (Test-Path -LiteralPath $failedFile -PathType Leaf)) { return @() }
    return @([IO.File]::ReadAllLines($failedFile) | ForEach-Object { $_.Trim() } | Where-Object { $_ -match $PcVersionPattern })
}

function Add-FailedVersion([string] $Version) {
    if ((Get-FailedVersions) -notcontains $Version) {
        [IO.File]::AppendAllText($failedFile, "$Version`r`n", [Text.Encoding]::ASCII)
    }
    Write-Log "recorded $Version in $failedFile`: it is never tried again (delete the line to allow it)"
}

# pending: written after the new release is in place and before the service is stopped, removed
# after the health check or a completed rollback. stage=installing: the switch may or may not
# have happened; stage=rolling_back: the new release did run and the rollback did not finish.
function Write-Pending([string] $PrevDir, [string] $NewVersion, [string] $Stage) {
    $text = "prev_dir=$PrevDir`r`nnew_version=$NewVersion`r`nstage=$Stage`r`n"
    Write-FileAtomic $pendingFile ([Text.Encoding]::ASCII.GetBytes($text))
}

function Read-Pending {
    if (-not (Test-Path -LiteralPath $pendingFile -PathType Leaf)) { return $null }
    $values = @{}
    foreach ($line in [IO.File]::ReadAllLines($pendingFile)) {
        $i = $line.IndexOf('=')
        if ($i -gt 0) { $values[$line.Substring(0, $i)] = $line.Substring($i + 1) }
    }
    $p = @{ PrevDir = $values['prev_dir']; NewVersion = $values['new_version']; Stage = $values['stage'] }
    if (-not (Test-ReleaseName $p.PrevDir) -or $p.NewVersion -notmatch $PcVersionPattern -or @('installing', 'rolling_back') -notcontains $p.Stage) {
        throw "$pendingFile is not readable; remove it after checking $currentPath by hand"
    }
    return $p
}

# ------------------------------------------------------------------ releases on disk

# A release folder name: what install-agent.ps1 names a release (X.Y or X.Y.Z).
function Test-ReleaseName([string] $Name) { return [bool]($Name -match '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})(\.(0|[1-9][0-9]{0,5}))?$') }

# The release folder name "current" points to; $null when there is no "current". Throws when it
# is not a junction to releases\<version>\.
function Get-CurrentDir {
    if (-not (Test-Path -LiteralPath $currentPath)) { return $null }
    $item = Get-Item -LiteralPath $currentPath -Force
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "$currentPath is not a junction; refusing" }
    $target = [string](@($item.Target)[0])
    if ($target.StartsWith('\\?\')) { $target = $target.Substring(4) }
    $target = [IO.Path]::GetFullPath($target).TrimEnd('\')
    $name = Split-Path -Leaf $target
    if (-not [string]::Equals((Split-Path -Parent $target), $releasesDir, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-ReleaseName $name)) {
        throw "$currentPath points to $target, not to $releasesDir\<version>; refusing"
    }
    return $name
}

function Set-CurrentDir([string] $Name) {
    $target = Join-Path $releasesDir $Name
    if (-not (Test-Path -LiteralPath (Join-Path $target "$ServiceName.exe") -PathType Leaf)) { throw "$target has no $ServiceName.exe; not switching to it" }
    Remove-Junction $currentPath
    New-Item -ItemType Junction -Path $currentPath -Target $target | Out-Null
    Write-Log "current -> releases\$Name"
}

# Leftovers of a run killed while unpacking (every unpack holds the lock).
function Remove-Staging {
    if (-not (Test-Path -LiteralPath $releasesDir -PathType Container)) { return }
    foreach ($d in @(Get-ChildItem -LiteralPath $releasesDir -Directory -Force -Filter '.staging-*')) {
        if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
        Write-Log "removing releases\$($d.Name) (left by an interrupted run)"
        try { Remove-Item -LiteralPath $d.FullName -Recurse -Force }
        catch { Write-Log "could not remove all of releases\$($d.Name): $($_.Exception.Message)" }
    }
}

# Ids of the trays running from $Folder, or the name of an executable in it that is in use.
# The process list alone is not enough: a tray started through the "current" junction (the
# sign-in task starts current\ShadowTray.exe) keeps that path as its image name, whatever
# release it was started from; a running executable cannot be opened for writing, whichever
# path started it.
function Get-ReleaseUsers([string] $Folder) {
    $users = @(& $hooks.TrayProcessesIn @($Folder))
    foreach ($exe in @('ShadowTray.exe', "$ServiceName.exe")) {
        $path = Join-Path $Folder $exe
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        try { ([IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)).Dispose() }
        catch { $users += "$exe in use" }
    }
    return , $users
}

# Keeps $Current, $Previous and the newest other releases that did not fail, up to
# $KeepReleases; deletes the rest (failed ones first: they never count as a release to go back
# to) except a folder a tray or the service runs from (never stopped here).
function Remove-OldReleases([string] $Current, [string] $Previous) {
    $failed = Get-FailedVersions
    $names = @(Get-ChildItem -LiteralPath $releasesDir -Directory -Force |
            Where-Object { -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Test-ReleaseName $_.Name) } |
            ForEach-Object { $_.Name } | Sort-Object -Descending { [version]$_ })
    $kept = 0
    if ($Current) { $kept++ }
    if ($Previous -and $Previous -ne $Current) { $kept++ }
    foreach ($name in $names) {
        if ($name -eq $Current -or $name -eq $Previous) { continue }
        if ($failed -notcontains $name -and $kept -lt $KeepReleases) { $kept++; continue }
        $folder = Join-Path $releasesDir $name
        $users = Get-ReleaseUsers $folder
        if ($users.Count) { Write-Log "keeping releases\${name}: in use ($($users -join ', '))"; continue }
        Write-Log "removing old release releases\$name"
        try { Remove-Item -LiteralPath $folder -Recurse -Force }
        catch { Write-Log "could not remove all of releases\$name`: $($_.Exception.Message)" }
    }
}

# ------------------------------------------------------------------ service and health

# @{ Version; Started } from health.json, or $null (missing, empty, being written, not JSON).
function Read-Health {
    try {
        # FileShare.Read: while the service writes (no sharing) this open fails and is tried again.
        $stream = [IO.File]::Open($healthFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        try {
            if ($stream.Length -gt $PcMaxSmallBytes) { return $null }
            $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
            $text = $reader.ReadToEnd()
        }
        finally { $stream.Dispose() }
        if (-not $text.Trim()) { return $null }
        $j = $text | ConvertFrom-Json
        if ($null -eq $j -or -not $j.PSObject.Properties['version'] -or -not $j.PSObject.Properties['started']) { return $null }
        return @{ Version = [string]$j.version; Started = ($j.started -is [bool] -and $j.started) }
    }
    catch { return $null }
}

function Test-Healthy([string] $Version) {
    if ((& $hooks.ServiceStatus) -ne 'Running') { return $false }
    $h = Read-Health
    return $null -ne $h -and $h.Started -and $h.Version -eq $Version
}

# Up to $HealthTimeoutSeconds for the service running with health.json = $Version, started.
function Wait-Healthy([string] $Version) {
    $deadline = [DateTime]::UtcNow.AddSeconds($HealthTimeoutSeconds)
    $poll = if ($HealthTimeoutSeconds -lt 10) { 250 } else { 2000 }
    while ($true) {
        if (Test-Healthy $Version) { return $true }
        if ([DateTime]::UtcNow -ge $deadline) { break }
        Start-Sleep -Milliseconds $poll
    }
    $h = Read-Health
    $seen = if ($h) { "version $($h.Version), started $($h.Started)" } else { 'none' }
    Write-Log "the service did not report $Version within $HealthTimeoutSeconds s (service: $(& $hooks.ServiceStatus); health.json: $seen)"
    return $false
}

# Empties health.json (in place, keeping its ACL) so only a write by the service started next counts.
function Clear-Health {
    if (-not (Test-Path -LiteralPath $healthFile -PathType Leaf)) { return }
    $s = [IO.File]::Open($healthFile, [IO.FileMode]::Truncate, [IO.FileAccess]::Write, [IO.FileShare]::None)
    $s.Dispose()
}

function Stop-AgentService {
    $status = & $hooks.ServiceStatus
    if ($status -and $status -ne 'Stopped') { & $hooks.StopService }
}

# $RetryDelays: seconds to wait before each further attempt when starting fails (only a failing
# start is tried again; whether the started service is healthy is Wait-Healthy's job). Any start
# error counts, not only "access denied": the message is localised and an error that persists
# only costs the waits before the usual rollback.
function Start-AgentService([int[]] $RetryDelays = @()) {
    $attempts = $RetryDelays.Count + 1
    for ($i = 1; $i -le $attempts; $i++) {
        try { & $hooks.StartService; return $true }
        catch {
            $why = $_.Exception.Message
            if ($i -eq $attempts) {
                $n = if ($attempts -gt 1) { " (attempt $i/$attempts)" } else { '' }
                Write-Log "starting the service failed$n`: $why"
                return $false
            }
            $wait = $RetryDelays[$i - 1]
            Write-Log "starting the service failed (attempt $i/$attempts), retrying in $wait s: $why"
            & $hooks.Sleep $wait
        }
    }
}

# ------------------------------------------------------------------ rollback and recovery

# The release $Bad failed: back to $PrevDir. Always ends the run (exit 1).
function Invoke-Rollback([string] $Bad, [string] $PrevDir) {
    Write-Pending $PrevDir $Bad 'rolling_back'
    Add-FailedVersion $Bad
    try { Stop-AgentService } catch { Write-Log "stopping the service failed: $($_.Exception.Message)" }
    try { Clear-Health } catch { Write-Log "health.json not cleared: $($_.Exception.Message)" }
    if ((Get-CurrentDir) -ne $PrevDir) { Set-CurrentDir $PrevDir }
    [void](Start-AgentService)
    if (Wait-Healthy $PrevDir) {
        Remove-Item -LiteralPath $pendingFile -Force
        Write-Log "update to $Bad rolled back; the service runs $PrevDir again"
        Write-UpdaterEvent 'Warning' $EventRolledBack "Shadow Assistant PC update to $Bad rolled back (güncelleme geri alındı); the service runs $PrevDir again. $Bad is in $failedFile and is not tried again."
        Remove-OldReleases $PrevDir ''
    }
    else {
        # pending stays: the next run repeats the rollback.
        Write-Log "update to $Bad rolled back, but the previous release $PrevDir does not report healthy either; the next run tries again. Check $DataRoot\logs\agent.log"
        Write-UpdaterEvent 'Error' $EventRolledBack "Shadow Assistant PC update to $Bad rolled back, but $PrevDir does not start either. See $DataRoot\logs\agent.log and updater.log."
    }
    Exit-Run 1
}

# A run killed after writing pending: finish it.
function Resume-Pending {
    $p = Read-Pending
    if (-not $p) { return }
    if (-not $installing) {
        Write-Log "an earlier run was interrupted (stage $($p.Stage), release $($p.NewVersion)); the next -Now run finishes it"
        return
    }
    if ($p.Stage -eq 'rolling_back') {
        Write-Log "an earlier rollback of $($p.NewVersion) did not finish; repeating it (releases\$($p.PrevDir))"
        Invoke-Rollback $p.NewVersion $p.PrevDir
    }
    $cur = Get-CurrentDir
    if ($cur -eq $p.NewVersion) {
        Write-Log "an earlier run was interrupted while installing $($p.NewVersion); rolling back to releases\$($p.PrevDir)"
        Invoke-Rollback $p.NewVersion $p.PrevDir
    }
    if ($cur -and $cur -ne $p.PrevDir) {
        throw "$pendingFile names $($p.NewVersion) (from $($p.PrevDir)), but current points to releases\$cur; check by hand, then remove $pendingFile"
    }
    # Killed before or during the switch: the new release never ran (not recorded as failed).
    if (-not $cur) { Set-CurrentDir $p.PrevDir }
    Write-Log "an earlier run was interrupted before switching to $($p.NewVersion); current is releases\$($p.PrevDir)"
    if ((& $hooks.ServiceStatus) -ne 'Running') {
        # A health.json left from before the interruption would pass Wait-Healthy at once.
        try { Clear-Health } catch { Write-Log "health.json not cleared: $($_.Exception.Message)" }
        [void](Start-AgentService)
        if (-not (Wait-Healthy $p.PrevDir)) {
            # As Exit-NotSwitched: pending stays (the next run starts the service again) and the
            # failure is an event, not only a log line. Not recorded as failed: $($p.NewVersion)
            # never ran, the release that does not come up is the previous one.
            Write-Log "the service does not report releases\$($p.PrevDir) after the interrupted run; not updating, $pendingFile stays so the next run tries again. Check $DataRoot\logs\agent.log"
            Write-UpdaterEvent 'Error' $EventFailed "Shadow Assistant PC update to $($p.NewVersion) was interrupted before switching, and the service does not report releases\$($p.PrevDir) healthy after starting it again. The next update run tries again; see $DataRoot\logs\agent.log and updater.log."
            Exit-Run 1
        }
    }
    Remove-Item -LiteralPath $pendingFile -Force
}

# The install stopped before the switch ("current" still the previous release). $Restarted:
# the service runs again (or never stopped). Only then is pending removed; otherwise it stays
# (stage installing, current = prev_dir) so the next run starts the service again
# (Resume-Pending) instead of finding it stopped and doing nothing. Always ends the run (exit 1).
function Exit-NotSwitched([bool] $Restarted, [string] $NewVersion) {
    if ($Restarted) {
        Remove-Item -LiteralPath $pendingFile -Force
    }
    else {
        Write-Log "the service is not running and could not be started; $pendingFile stays, so the next run tries to start it again"
        Write-UpdaterEvent 'Error' $EventFailed "Shadow Assistant PC update to $NewVersion stopped before switching, and the service could not be started again. The next update run tries again; see updater.log."
    }
    Exit-Run 1
}

# ------------------------------------------------------------------ install

# Unpacks the verified package into releases\<Version>\ (service, tray, scripts\) under the 8.3
# ACL of the installation root, which every release folder inherits.
function Install-Release([string] $Zip, [string] $Version) {
    & $hooks.SetFolderAcl $InstallRoot (Get-InstallRootGrants $serviceSid)
    if (-not (Test-Path -LiteralPath $releasesDir)) { New-Item -ItemType Directory -Path $releasesDir | Out-Null }
    $staging = Join-Path $releasesDir ('.staging-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
    try {
        $pkg = Expand-PcPackage $Zip $Version $staging
        $out = Join-Path $staging 'release'
        Move-Item -LiteralPath (Join-Path $pkg 'service') -Destination $out
        # Files both hold were checked identical (Expand-PcPackage), as install-agent.ps1 does.
        Copy-Item -Path (Join-Path ([Management.Automation.WildcardPattern]::Escape((Join-Path $pkg 'tray'))) '*') -Destination $out -Recurse -Force
        Move-Item -LiteralPath (Join-Path $pkg 'scripts') -Destination (Join-Path $out 'scripts')
        $target = Join-Path $releasesDir $Version
        if (Test-Path -LiteralPath $target) {
            $users = Get-ReleaseUsers $target
            if ($users.Count) { throw "releases\$Version exists and is in use ($($users -join ', ')); not replacing it" }
            Write-Log "replacing the existing releases\$Version (not current)"
            Remove-Item -LiteralPath $target -Recurse -Force
        }
        Move-Item -LiteralPath $out -Destination $target
    }
    finally {
        if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

# ------------------------------------------------------------------ main

function Invoke-Updater {
    if (-not (& $hooks.IsElevated)) {
        # Not Write-Log: the log folder is Administrators and SYSTEM only, so an unelevated run
        # would add a "log file not written: access denied" line to this message.
        Write-Host 'update-pc: run this from an elevated PowerShell (Run as administrator); the scheduled task runs it as SYSTEM'
        Exit-Run 2
    }
    Initialize-StateFolder
    if ($Mode -eq 'Disable') {
        Write-FileAtomic $disabledFile ([Text.Encoding]::ASCII.GetBytes("automatic updates off; update-pc.ps1 -Enable turns them on`r`n"))
        Write-Log "automatic updates are off ($disabledFile); -Now still updates by hand"
        Exit-Run 0
    }
    if ($Mode -eq 'Enable') {
        if (Test-Path -LiteralPath $disabledFile) { Remove-Item -LiteralPath $disabledFile -Force }
        Write-Log 'automatic updates are on'
        Exit-Run 0
    }
    $disabled = Test-Path -LiteralPath $disabledFile
    if ($Mode -eq 'Scheduled' -and $disabled) {
        Write-Log "automatic updates are off ($disabledFile; update-pc.ps1 -Enable turns them on)"
        Exit-Run 0
    }
    Lock-Run
    if ($installing) { Remove-Staging }
    Resume-Pending

    $curDir = Get-CurrentDir
    if (-not $curDir) {
        Write-Log "no PC release installed ($currentPath missing); install it first with install-pc.ps1"
        Exit-Run 0
    }
    if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $releasesDir $curDir) "$ServiceName.exe") -PathType Leaf)) {
        throw "releases\$curDir has no $ServiceName.exe; refusing"
    }
    [void]($curDir -match '^(\d+)\.(\d+)(\.(\d+))?$')
    $series = "$($Matches[1]).$($Matches[2])"
    $curN = if ($Matches[4]) { [int]$Matches[4] } else { -1 }
    if ($curN -lt 0) { Write-Log "the installed release is a local build ('$curDir'); the newest pc-v$series.<n> replaces it" }
    if ($disabled) { Write-Log "automatic updates are off ($disabledFile)" }

    if (Test-Path -LiteralPath $downloadDir) { Remove-Item -LiteralPath $downloadDir -Recurse -Force }
    New-Item -ItemType Directory -Path $downloadDir | Out-Null
    $versions = Get-PcReleaseVersions $releaseSource $downloadDir
    if ($null -eq $versions) {
        Write-Log "the release list could not be fetched from $(Format-PcReleaseSource $releaseSource) (offline, rate limit or outage); trying again at the next run"
        Exit-Run 0
    }
    $pick = Select-PcRelease $versions $series $curN (Get-FailedVersions)
    foreach ($s in $pick.Skipped) { Write-Log "skipped: $s" }
    $target = $pick.Version
    if (-not $target) {
        Write-Log "up to date: $curDir is the newest usable pc-v$series.<n> release"
        Exit-Run 0
    }
    if ($Mode -eq 'Check') {
        Write-Log "update available: $curDir -> $target (run: update-pc.ps1 -Now)"
        Exit-Run 0
    }

    $status = & $hooks.ServiceStatus
    if ($status -ne 'Running') {
        Write-Log "the service $ServiceName is not running ($(if ($status) { $status } else { 'not installed' })); not updating to $target (the health check needs it running)"
        Exit-Run 0
    }
    if (-not (Test-Healthy $curDir)) {
        $h = Read-Health
        $seen = if ($h) { "version $($h.Version), started $($h.Started)" } else { 'none' }
        throw "the running service has not reported $curDir in $healthFile (got: $seen); not updating to $target. Run install-agent.ps1 or install-pc.ps1 again (it creates health.json) and restart the service"
    }

    if (-not (Test-Path -LiteralPath $publicKey -PathType Leaf)) { throw "$publicKey is missing; nothing is installed (install-pc.ps1 puts it there)" }
    $why = & $hooks.AclProblem $publicKey $adminOnly
    if ($why) { throw "the ACL of $publicKey is not Administrators and SYSTEM only ($why); refusing" }
    $zip = Get-PcVerifiedPackage $releaseSource $target $downloadDir $publicKey
    if (-not $zip) {
        Write-Log "pc-v$target`: an asset is not available yet (offline or still uploading); trying again at the next run"
        Exit-Run 0
    }
    Write-Log "pc-v$target`: signature and checksum verified"
    if ($Mode -eq 'DryRun') {
        Write-Log "dry run: pc-v$target is downloaded and verified; -Now would install it and restart the service (nothing changed)"
        Exit-Run 0
    }

    Write-Log "installing pc-v$target (from $curDir)"
    Install-Release $zip $target
    Remove-Item -LiteralPath $downloadDir -Recurse -Force

    Write-Pending $curDir $target 'installing'
    try { Stop-AgentService }
    catch {
        Write-Log "stopping the service failed ($($_.Exception.Message)); nothing switched"
        $restarted = ((& $hooks.ServiceStatus) -eq 'Running') -or (Start-AgentService)
        Exit-NotSwitched $restarted $target
    }
    # Only a write by the service started next counts (after the stop: a failed stop leaves the
    # running service's health.json as it was).
    try { Clear-Health }
    catch {
        Write-Log "emptying health.json failed ($($_.Exception.Message)); nothing switched"
        Exit-NotSwitched (Start-AgentService) $target
    }
    try { Set-CurrentDir $target }
    catch {
        Write-Log "switching current failed: $($_.Exception.Message)"
        Invoke-Rollback $target $curDir
    }
    if (-not (Start-AgentService $StartRetryDelays) -or -not (Wait-Healthy $target)) {
        Invoke-Rollback $target $curDir
    }
    Remove-Item -LiteralPath $pendingFile -Force
    Write-Log "updated: the service runs $target (was $curDir)"
    Write-UpdaterEvent 'Information' $EventUpdated "Shadow Assistant PC updated from $curDir to $target."
    Remove-OldReleases $target $curDir
    Exit-Run 0
}

try {
    Invoke-Updater
}
catch {
    if ($_.Exception.Message -ne 'update-pc:exit') {
        $script:exitCode = 1
        Write-Log "error: $($_.Exception.Message)"
        if ($installing) { Write-UpdaterEvent 'Error' $EventFailed "Shadow Assistant PC update failed: $($_.Exception.Message)" }
    }
}
finally {
    # Only the run that holds the lock owns download\, and it cleans up before letting go.
    if ($script:lock) {
        if (Test-Path -LiteralPath $downloadDir) { Remove-Item -LiteralPath $downloadDir -Recurse -Force -ErrorAction SilentlyContinue }
        $script:lock.Dispose()
        $script:lock = $null
    }
}
exit $script:exitCode
