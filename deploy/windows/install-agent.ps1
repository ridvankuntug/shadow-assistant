<#
.SYNOPSIS
    Installs or updates the Shadow Assistant PC agent service ("ShadowAgent").

.DESCRIPTION
    First install of the PC system service of docs/13 (section 6.4 "First install",
    8.2 account and privileges, 8.3 ACLs). Must run elevated; -WhatIf runs without
    elevation and changes nothing, it only prints what would be done.

    Steps, in this order:
      1. Read the version of the published service (ShadowAgent.dll product version,
         built from the repo-root VERSION) and stop a running ShadowAgent (it sends
         agent_bye "stopping" to the Core).
      2. Copy the service's publish folder and the tray's publish folder (both into
         the same folder: the service accepts only a tray next to itself, docs/13
         3.1 and 8.4) to C:\Program Files\ShadowAssistant\releases\<version>\ and
         point the "current" directory junction at it. Both must be the same
         version, and a file both publish folders hold (Shadow.Pipe.dll) must be
         identical; otherwise the install stops before changing anything.
      3. Create or update the service: automatic start, account
         NT AUTHORITY\LocalService (an existing install under the earlier virtual
         account NT SERVICE\ShadowAgent is switched over), image path
         ...\current\ShadowAgent.exe; required privileges SeShutdownPrivilege +
         SeChangeNotifyPrivilege only (sc privs); restricted service SID
         NT SERVICE\ShadowAgent (sc sidtype restricted), which every ACL below is
         given; recovery restart after 5 s / 10 s / 60 s, counter reset after one
         day, also on a non-crash failure (sc failure + sc failureflag).
         LocalService, not the virtual account: a virtual account gets no
         permission to query the console session (WTSQuerySessionInformation:
         "Access is denied"), so the service could not tell who is signed in
         (docs/13 8.2).
      4. Grant the account right SeShutdownPrivilege to the service SID
         NT SERVICE\ShadowAgent (LSA, LsaAddAccountRights). Nothing is granted to
         LocalService itself.
      5. Folders and ACLs (docs/13 8.3), each written whole: owner Administrators,
         inheritance from the parent disabled, exactly these entries and no other
         (read back and checked; the install stops on any difference):
           Program Files\ShadowAssistant\   Administrators, SYSTEM: full; Users, service: read+execute
           ProgramData\ShadowAssistant\     Administrators, SYSTEM: full; service, Users: list this folder
             agent\                         Administrators, SYSTEM: full; service: read
             agent\agent.token              Administrators, SYSTEM: full; service: read
             agent\health.json              Administrators, SYSTEM: full; service: modify
             logs\                          Administrators, SYSTEM: full; service: modify; Users: read
         Built-in groups are given by SID, so a localised Windows works the same.
      6. Write agent\agent.json ({"pi":{"host":...,"port":...}}) when -PiAddress is given.
      7. Store the agent token, encrypted with DPAPI (LocalMachine scope, the
         service's entropy) in agent\agent.token. The token is never a command-line
         argument: it is asked with Read-Host -AsSecureString, or read from
         -TokenFile, or piped in with -TokenFromStdin. An existing token is kept
         unless -SetToken (or a token source) is given. A kept agent.json or
         agent.token gets its ACL written again all the same.
      8. Register the event log source "ShadowAgent" (Application log).
      9. Start the service (not with -NoStart).

    Not done here: the updater's scheduled task (install-pc.ps1, T12.6). The tray's
    sign-in task is install-core-task.ps1 (run it again after this script; by default
    it starts the tray installed here).

.PARAMETER PiAddress
    The Pi's IPv4 LAN address (never the Tailscale name, docs/13 1.1). Required on
    the first install; later runs keep the existing agent.json when omitted.
.PARAMETER PiPort
    The Core's plain LAN port (CORE_PORT on the Pi). Required with -PiAddress.
.PARAMETER PublishDir
    Output of `dotnet publish src\ShadowAgent -c Release -o publish` in
    deploy\windows\agent. Default: agent\publish next to this script.
.PARAMETER TrayPublishDir
    Output of `dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish`
    in deploy\windows\tray. Default: tray\publish next to this script.
.PARAMETER NoTray
    Install the service without the tray (the service then refuses every tray).
.PARAMETER InstallRoot
    Default: C:\Program Files\ShadowAssistant.
    The data folder is always %ProgramData%\ShadowAssistant (the service's
    default, docs/13 7.2); it is not a parameter, so the service and the files
    written here can never point at different folders.
.PARAMETER TokenFile
    Read the token from the first line of this file instead of prompting. Delete
    the file afterwards.
.PARAMETER TokenFromStdin
    Read the token from the first line piped into the script (see the last
    example) instead of prompting. The piped text is never printed, not even
    with -WhatIf or -Verbose (-WhatIf does not read it at all). Piped input
    without -TokenFromStdin is refused.
.PARAMETER TokenPipeline
    Not for direct use: receives the piped lines for -TokenFromStdin. Never give
    the token as an argument.
.PARAMETER SetToken
    Ask for a new token even if agent.token exists.
.PARAMETER Force
    Overwrite an existing releases\<version> folder (by default an installed
    version's files are kept, so a re-run only reconfigures). Exit a tray running
    from that folder first (tray menu: Cikis): a running exe cannot be deleted.
.PARAMETER NoStart
    Do not start the service at the end.

.EXAMPLE
    .\install-agent.ps1 -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf
.EXAMPLE
    .\install-agent.ps1 -PiAddress 192.0.2.10 -PiPort 8700
.EXAMPLE
    Get-Content .\token.txt | .\install-agent.ps1 -TokenFromStdin -SetToken
    Only the first line is used. Delete token.txt afterwards.
#>
#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string] $PiAddress,
    [ValidateRange(1, 65535)] [int] $PiPort,
    [string] $PublishDir,
    [string] $TrayPublishDir,
    [switch] $NoTray,
    [string] $InstallRoot,
    [string] $TokenFile,
    [switch] $TokenFromStdin,
    # Only so piped lines bind (to [object]: no conversion, so no binding error that could
    # quote them); the script reads them from $input below and never uses this variable.
    [Parameter(ValueFromPipeline = $true, DontShow = $true)] [object] $TokenPipeline,
    [switch] $SetToken,
    [switch] $Force,
    [switch] $NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# All piped lines (the script body is its end block, so $input holds every one of them).
$pipedLines = @($input)
$tokenAsArgument = $PSBoundParameters.ContainsKey('TokenPipeline') -and -not $MyInvocation.ExpectingInput
$TokenPipeline = $null
if ($tokenAsArgument) { throw 'The token is never a command-line argument: pipe it in with -TokenFromStdin, or use -TokenFile or the prompt.' }

. (Join-Path $PSScriptRoot 'agent-common.ps1')

# ------------------------------------------------------------------ inputs

if (-not $PublishDir) { $PublishDir = Join-Path $PSScriptRoot 'agent\publish' }
$PublishDir = [IO.Path]::GetFullPath($PublishDir)
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramFiles 'ShadowAssistant' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$DataRoot = Join-Path $env:ProgramData 'ShadowAssistant'

$dryRun = [bool]$WhatIfPreference
if (-not (Test-Elevated)) {
    if ($dryRun) { Write-Warning 'Not elevated: fine for -WhatIf; a real run must be started as administrator.' }
    else { throw 'Run this script from an elevated PowerShell (Run as administrator), or add -WhatIf for a dry run.' }
}

if ($TokenFile -and $TokenFromStdin) { throw 'Give either -TokenFile or -TokenFromStdin, not both.' }
if ($pipedLines.Count -gt 0 -and -not $TokenFromStdin) { throw 'Input was piped into the script: add -TokenFromStdin to read the token from it.' }
if ($TokenFromStdin -and $pipedLines.Count -eq 0) { throw '-TokenFromStdin needs the token piped in: Get-Content .\token.txt | .\install-agent.ps1 -TokenFromStdin ...' }
if ($PiAddress -and -not $PiPort) { throw '-PiPort is required with -PiAddress.' }
if ($PiPort -and -not $PiAddress) { throw '-PiAddress is required with -PiPort.' }
if ($PiAddress -and -not (Test-Ipv4Address $PiAddress)) {
    throw "-PiAddress must be the Pi's IPv4 LAN address (a.b.c.d), not a name."
}

$exe = Join-Path $PublishDir "$ServiceName.exe"
$dll = Join-Path $PublishDir "$ServiceName.dll"
if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or -not (Test-Path -LiteralPath $dll -PathType Leaf)) {
    throw "Service not published: $exe is missing. In deploy\windows\agent run: dotnet publish src\ShadowAgent -c Release -o publish"
}
$version = (Get-Item -LiteralPath $dll).VersionInfo.ProductVersion
if ($version) { $version = $version.Trim() }
if (-not $version -or $version -notmatch '^\d+\.\d+(\.\d+)?$') {
    throw "Cannot read a release version (X.Y or X.Y.Z) from $dll (got '$version')."
}

$releases = Join-Path $InstallRoot 'releases'
$release = Join-Path $releases $version
$current = Join-Path $InstallRoot 'current'
$imagePath = Join-Path $current "$ServiceName.exe"
$agentDir = Join-Path $DataRoot 'agent'
$logDir = Join-Path $DataRoot 'logs'
$settingsFile = Join-Path $agentDir 'agent.json'
$tokenPath = Join-Path $agentDir 'agent.token'
$healthFile = Join-Path $agentDir 'health.json'
$serviceSid = Get-ServiceSid $ServiceName
# Whether step 2 copies files: a new version, or -Force over an installed one.
$releaseExists = Test-Path -LiteralPath $release
$willCopy = $Force -or -not $releaseExists

# The tray goes into the same release folder: the service accepts only a tray next to itself
# (InstalledTrayImageCheck), i.e. under Program Files, which only administrators can write.
# Checked only when it is copied: a re-run that keeps the release (e.g. -SetToken) needs no publish.
if (-not $NoTray -and $willCopy) {
    if (-not $TrayPublishDir) { $TrayPublishDir = Join-Path $PSScriptRoot 'tray\publish' }
    $TrayPublishDir = [IO.Path]::GetFullPath($TrayPublishDir)
    $trayExe = Join-Path $TrayPublishDir 'ShadowTray.exe'
    $trayDll = Join-Path $TrayPublishDir 'ShadowTray.dll'
    if (-not (Test-Path -LiteralPath $trayExe -PathType Leaf) -or -not (Test-Path -LiteralPath $trayDll -PathType Leaf)) {
        throw "Tray not published: $trayExe is missing. In deploy\windows\tray run: dotnet publish src\ShadowTray\ShadowTray.csproj -c Release -o publish (or add -NoTray)"
    }
    $trayVersion = (Get-Item -LiteralPath $trayDll).VersionInfo.ProductVersion
    if ($trayVersion) { $trayVersion = $trayVersion.Trim() }
    if ($trayVersion -ne $version) {
        throw "Tray version '$trayVersion' ($trayDll) is not the service version '$version': publish both from the same commit (and the same -p:ShadowVersion)."
    }
    $clash = Get-PublishClash $PublishDir $TrayPublishDir
    if ($clash) { throw "$clash Publish the service and the tray from the same commit." }
}

# Without elevation (only -WhatIf gets here so) the agent folder of an installed machine is not
# listable (8.3 ACL): the dry run then plans as if the file were there (a re-run keeps it)
# instead of stopping. A real run rethrows. (Test-Path writes False before the error, so its
# output is not used on that path.)
function Test-DataFile([string] $Path) {
    $found = $false
    try { $found = [bool](Test-Path -LiteralPath $Path -PathType Leaf) }
    catch [UnauthorizedAccessException] {
        if (-not $dryRun) { throw }
        Write-Warning "$Path not readable without elevation; planned as present."
        $found = $true
    }
    return $found
}

$settingsExists = Test-DataFile $settingsFile
if (-not $PiAddress -and -not $settingsExists) {
    throw "First install: -PiAddress and -PiPort are required ($settingsFile does not exist)."
}
if (-not $NoTray -and -not $willCopy -and -not (Test-Path -LiteralPath (Join-Path $release 'ShadowTray.exe') -PathType Leaf)) {
    throw "Release $version is installed without the tray ($release has no ShadowTray.exe): add -Force to copy it again with the tray (exit a running tray first)."
}
# -Force deletes the release folder after the service is stopped: a tray running from it holds
# its files, the delete would stop halfway and leave the service stopped on a broken release.
if ($Force -and $releaseExists) {
    $running = @(Get-TrayProcessesIn @($release, $current))
    if ($running) { throw "A tray runs from the installed release (process $($running -join ', ')): exit it first (tray menu: Cikis), then run again." }
}
$tokenExists = Test-DataFile $tokenPath
$wantToken = $SetToken -or $TokenFile -or $TokenFromStdin -or -not $tokenExists

Write-Output "Version      : $version"
Write-Output "Release      : $release"
Write-Output "Image path   : $imagePath"
Write-Output "Account      : $ServiceAccount, service SID $ServiceSidName ($serviceSid)"
Write-Output "Tray         : $(if ($NoTray) { 'not installed (-NoTray)' } else { "$TrayPublishDir -> $(Join-Path $current 'ShadowTray.exe')" })"
Write-Output "Settings     : $settingsFile$(if ($PiAddress) { " (pi $PiAddress`:$PiPort)" } else { ' (kept)' })"
Write-Output "Token        : $tokenPath$(if ($wantToken) { ' (new, DPAPI LocalMachine)' } else { ' (kept)' })"
Write-Output "Logs         : $logDir"
if ($dryRun) { Write-Output 'Dry run (-WhatIf): nothing is changed.' }

# Ask for the token first, so a typo or Ctrl+C leaves the machine untouched.
$tokenBytes = $null
if ($wantToken -and -not $dryRun) {
    $tokenBytes = Read-AgentToken -TokenFile $TokenFile -PipedLines $pipedLines -FromPipeline:$TokenFromStdin
}

try {
    # -------------------------------------------------------------- 1. stop
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped' -and $PSCmdlet.ShouldProcess($ServiceName, 'Stop service (agent_bye stopping)')) {
        Stop-Service -Name $ServiceName
        (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    }

    # -------------------------------------------------------------- 2. files and junction
    foreach ($dir in @($InstallRoot, $releases)) {
        if (-not (Test-Path -LiteralPath $dir) -and $PSCmdlet.ShouldProcess($dir, 'Create folder')) {
            New-Item -ItemType Directory -Path $dir | Out-Null
        }
    }
    $copy = $true
    if (Test-Path -LiteralPath $release) {
        if ($Force) {
            if ($PSCmdlet.ShouldProcess($release, 'Remove existing release folder')) { Remove-Item -LiteralPath $release -Recurse -Force }
        }
        else {
            # Same version already there (e.g. a re-run for -SetToken): keep its files.
            Write-Output "Release $version is already installed; its files are kept (-Force overwrites them)."
            $copy = $false
        }
    }
    if ($copy -and $PSCmdlet.ShouldProcess($release, "Copy $PublishDir")) {
        Copy-Item -LiteralPath $PublishDir -Destination $release -Recurse
    }
    # Files both hold were checked identical above, so the overwrite changes nothing.
    if ($copy -and -not $NoTray -and $PSCmdlet.ShouldProcess($release, "Copy the tray $TrayPublishDir")) {
        Copy-Item -Path (Join-Path $TrayPublishDir '*') -Destination $release -Recurse -Force
    }
    if ($PSCmdlet.ShouldProcess($current, "Point junction at $release")) {
        Remove-Junction $current
        New-Item -ItemType Junction -Path $current -Target $release | Out-Null
    }

    # -------------------------------------------------------------- 3. service
    $binPath = "`"$imagePath`""
    # LocalService has no password; sc takes it as an empty one.
    $logon = @('obj=', $ServiceAccount, 'password=', '')
    if ($svc) {
        # The logon account as the SCM stores it (registry, not CIM: importing CimCmdlets under
        # -WhatIf prints a line per alias it would set).
        $key = Get-ItemProperty -LiteralPath "HKLM:\SYSTEM\CurrentControlSet\Services\$ServiceName" -ErrorAction SilentlyContinue
        $was = if ($key -and $key.PSObject.Properties['ObjectName']) { $key.ObjectName } else { $null }
        if ($was -and $was -ne $ServiceAccount) { Write-Output "Account change: $was -> $ServiceAccount (docs/13 8.2)." }
        Invoke-Sc (@('config', $ServiceName, 'binPath=', $binPath, 'start=', 'auto') + $logon + @('DisplayName=', $DisplayName))
    }
    else {
        Invoke-Sc (@('create', $ServiceName, 'binPath=', $binPath, 'start=', 'auto') + $logon + @('DisplayName=', $DisplayName))
    }
    Invoke-Sc @('description', $ServiceName, 'Shadow Assistant PC agent: the PC side of the agent channel to the Pi (docs/13).')
    Invoke-Sc @('privs', $ServiceName, 'SeShutdownPrivilege/SeChangeNotifyPrivilege')
    Invoke-Sc @('sidtype', $ServiceName, 'restricted')
    Invoke-Sc @('failure', $ServiceName, 'reset=', '86400', 'actions=', 'restart/5000/restart/10000/restart/60000')
    Invoke-Sc @('failureflag', $ServiceName, '1')

    # -------------------------------------------------------------- 4. LSA right
    if ($PSCmdlet.ShouldProcess($ServiceSidName, 'Grant account right SeShutdownPrivilege (LSA)')) {
        Set-AccountRight -Sid $serviceSid -Right 'SeShutdownPrivilege' -Grant
    }

    # -------------------------------------------------------------- 5. folders and ACLs
    $full = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
    $fileGrants = $full + @(New-AclGrant $serviceSid Read)
    Set-FolderAcl $InstallRoot (Get-InstallRootGrants $serviceSid)
    foreach ($dir in @($DataRoot, $agentDir, $logDir)) {
        if (-not (Test-Path -LiteralPath $dir) -and $PSCmdlet.ShouldProcess($dir, 'Create folder')) {
            New-Item -ItemType Directory -Path $dir | Out-Null
        }
    }
    # The root: only "list this folder" for the service and users; the children set their own.
    Set-FolderAcl $DataRoot ($full + @((New-AclGrant $serviceSid ReadAndExecute -ThisFolderOnly), (New-AclGrant $UsersSid ReadAndExecute -ThisFolderOnly)))
    Set-FolderAcl $agentDir ($full + @(New-AclGrant $serviceSid ReadAndExecute))
    Set-FolderAcl $logDir ($full + @((New-AclGrant $serviceSid Modify), (New-AclGrant $UsersSid ReadAndExecute)))

    # health.json (docs/13 6.4 step 4): the service writes it in place at every start, for the
    # updater's health check; it may modify this file only (it cannot create files in agent\).
    $healthExists = Test-DataFile $healthFile
    if (-not $healthExists -and $PSCmdlet.ShouldProcess($healthFile, 'Create (empty) for the service to write')) {
        Write-FileAtomic $healthFile ([byte[]]@())
        $healthExists = $true
    }
    if ($healthExists) { Set-FileAcl $healthFile ($full + @(New-AclGrant $serviceSid Modify)) }

    # -------------------------------------------------------------- 6. agent.json
    if ($PiAddress -and $PSCmdlet.ShouldProcess($settingsFile, "Write pi $PiAddress`:$PiPort")) {
        $json = '{"pi":{"host":"' + $PiAddress + '","port":' + $PiPort + '}}'
        Write-FileAtomic $settingsFile ([Text.UTF8Encoding]::new($false).GetBytes($json))
        Set-FileAcl $settingsFile $fileGrants
    }
    elseif (-not $PiAddress -and $settingsExists) {
        Set-FileAcl $settingsFile $fileGrants
    }

    # -------------------------------------------------------------- 7. token
    if ($wantToken -and $PSCmdlet.ShouldProcess($tokenPath, 'Store the agent token (DPAPI LocalMachine)')) {
        $blob = Protect-AgentToken $tokenBytes
        Write-FileAtomic $tokenPath $blob
        Set-FileAcl $tokenPath $fileGrants
        Write-Output "Token stored in $tokenPath."
    }
    elseif (-not $wantToken -and $tokenExists) {
        Set-FileAcl $tokenPath $fileGrants
    }

    # -------------------------------------------------------------- 8. event log source
    if ($PSCmdlet.ShouldProcess("Application log, source $ServiceName", 'Register event log source')) {
        Register-AgentEventSource
    }

    # -------------------------------------------------------------- 9. start
    if (-not $NoStart -and $PSCmdlet.ShouldProcess($ServiceName, 'Start service')) {
        Start-Service -Name $ServiceName
        Write-Output "Started. Log: $(Join-Path $logDir 'agent.log'); events: Application log, source $ServiceName."
    }
}
finally {
    if ($tokenBytes) { [Array]::Clear($tokenBytes, 0, $tokenBytes.Length) }
}
