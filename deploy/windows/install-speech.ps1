<#
.SYNOPSIS
    Installs whisper-svc and tts-svc to run without Docker, started by the ShadowAgent service.

.DESCRIPTION
    Copies a prepared folder (two Python 3.11 venvs and the models) and the services' code from
    this repository to C:\Program Files\ShadowAssistant\speech\ and turns the service's speech
    host on (docs/13 5.4). The services then run before anyone signs in and without Docker
    Desktop. Run it from the repository clone, elevated; -WhatIf runs without elevation, checks
    everything and changes nothing. Nothing is downloaded and Docker is not touched: the script
    prints which containers to stop.

    The source folder:
      <source>\whisper\         venv: services\whisper-svc requirements.txt + requirements-cuda.txt
      <source>\tts\             venv: services\tts-svc requirements.txt
      <source>\models\whisper\  config.json, model.bin, tokenizer.json, ...
      <source>\models\voices\   *.onnx + *.onnx.json, supertonic-3\

    Steps:
      1. Check the source, the installed service (it must know the speech host) and the free space.
      2. Copy into speech.new\ (Administrators and SYSTEM write; Users and the service read and
         run): Python itself without tests, Tk, IDLE and its own site-packages; the packages of
         both venvs without pip; the services' code; the models; the setting speech-host.json
         with the speech settings of .env.
      3. Check that nobody else can change a file there.
      4. Swap it with speech\. The old folder comes back if that fails.
    What the source holds then runs as the service: use only a folder you prepared yourself.

    An update of the service (update-pc.ps1) does not touch speech\. After a change in services\
    run this script again. Undo: uninstall-speech.ps1.

.PARAMETER Source
    The prepared folder.
.PARAMETER Restart
    Restart the ShadowAgent service, so the speech host starts at once. Without it a running
    service finds the new setting and files by itself within a minute. Required when the speech
    services already run from speech\, since their files are in use.
.PARAMETER EnvFile
    The .env docker compose uses; its speech settings (voice, idle unload, ...) are taken over.
    Default: .env in the repository. Only the names in speech-common.ps1 are read.
.PARAMETER InstallRoot
    Tests only (SHADOW_UPDATE_TEST=1), as -DataRoot and -Platform.

.EXAMPLE
    .\install-speech.ps1 -Source D:\shadow-speech -WhatIf
.EXAMPLE
    .\install-speech.ps1 -Source D:\shadow-speech -Restart
#>
#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)] [string] $Source,
    [switch] $Restart,
    [string] $EnvFile,
    [string] $InstallRoot,
    [string] $DataRoot,
    [hashtable] $Platform
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')
. (Join-Path $PSScriptRoot 'speech-common.ps1')

if (($InstallRoot -or $DataRoot -or $Platform) -and $env:SHADOW_UPDATE_TEST -ne '1') { throw '-InstallRoot, -DataRoot and -Platform are for the deploy tests only.' }
if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramFiles 'ShadowAssistant' }
if (-not $DataRoot) { $DataRoot = Join-Path $env:ProgramData 'ShadowAssistant' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$Source = $PSCmdlet.GetUnresolvedProviderPathFromPSPath($Source).TrimEnd('\')
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
if (-not $EnvFile) { $EnvFile = Join-Path $repo '.env' }
$hooks = Get-SpeechHooks $Platform
$dryRun = [bool]$WhatIfPreference
if (-not (& $hooks.IsElevated)) {
    if ($dryRun) { Write-Warning 'Not elevated: fine for -WhatIf; a real run must be started as administrator.' }
    else { throw 'Run this script from an elevated PowerShell (Run as administrator), or add -WhatIf for a dry run.' }
}

$speech = Join-Path $InstallRoot 'speech'
$staging = Join-Path $InstallRoot 'speech.new'
$old = Join-Path $InstallRoot 'speech.old'
$grants = Get-InstallRootGrants (Get-ServiceSid $ServiceName)

# ------------------------------------------------------------------ 1. checks

$settings = Get-SpeechEnvSettings $EnvFile
$plan = Get-SpeechPlan $Source (Join-Path $repo 'services') $settings
$files = 0
$bytes = [long]0
foreach ($part in $plan.Parts) {
    $count = Copy-SpeechTree -From $part.From -To $speech -Skip $part.Skip -CountOnly
    $files += $count.Files
    $bytes += $count.Bytes
}
$running = @(& $hooks.ProcessesIn $speech)

Write-Output "Source       : $Source (Python $($plan.Python))"
Write-Output "Target       : $speech ($files files, $([math]::Round($bytes / 1GB, 1)) GB)"
Write-Output "Settings     : $(if ($settings.Count) { ($settings.Keys | ForEach-Object { "$_=$($settings[$_])" }) -join ', ' } else { 'defaults' })"

$problems = @()
if (-not (Test-SpeechHostSupport (Join-Path $InstallRoot 'current\ShadowAgent.dll'))) {
    $problems += "The installed ShadowAgent service cannot run the speech services (not installed, or older than this feature). Update it first: & `"$InstallRoot\current\scripts\update-pc.ps1`" -Now"
}
else {
    $why = & $hooks.AclProblem $InstallRoot $grants
    if ($why) { $problems += "The ACL of $InstallRoot is not what install-agent.ps1 sets ($why); run install-pc.ps1 again first." }
}
if ($running.Count -and -not $Restart) { $problems += "The speech services run from $speech (process $($running -join ', ')): add -Restart." }
$free = ([IO.DriveInfo][IO.Path]::GetPathRoot($InstallRoot)).AvailableFreeSpace
if ($free -lt $bytes + 1GB) { $problems += "Not enough free space for $InstallRoot ($([math]::Round($free / 1GB, 1)) GB free)." }

if ($dryRun) {
    foreach ($p in $problems) { Write-Warning "A real run stops here: $p" }
    foreach ($part in $plan.Parts) { Write-Output "Would copy   : $($part.From) -> $speech\$($part.To)" }
    if ($Restart) { Write-Output "Would restart: service $ServiceName" }
    Write-Output 'Dry run (-WhatIf): nothing is changed.'
    return
}
if ($problems.Count) { throw "$($problems -join "`n")`nNothing is changed." }

$lock = Lock-SpeechUpdater $DataRoot
$stopped = $false
try {
    # -------------------------------------------------------------- 2. copy
    # Leftovers of an interrupted run. The parent folder is Administrators-only, so they are ours.
    # Interrupted in the middle of the swap, the old folder is the only complete one: back it goes.
    if (-not (Test-Path -LiteralPath $speech) -and (Test-Path -LiteralPath $old)) {
        [IO.Directory]::Move($old, $speech)
        Write-Output "Restored     : $speech (an earlier run was interrupted)"
    }
    foreach ($left in @($staging, $old)) {
        if (Test-Path -LiteralPath $left) { Remove-Item -LiteralPath $left -Recurse -Force }
    }
    New-Item -ItemType Directory -Path $staging | Out-Null
    & $hooks.SetFolderAcl $staging $grants
    foreach ($part in $plan.Parts) {
        Write-Output "Copying      : $($part.To)"
        [void](Copy-SpeechTree -From $part.From -To (Join-Path $staging $part.To) -Skip $part.Skip)
    }
    Write-SpeechSetting $staging $true $settings

    # -------------------------------------------------------------- 3. check
    & $hooks.SetTreeOwner $staging
    $why = & $hooks.TreeProblem $staging
    if ($why) { throw "$why; not installing." }

    # -------------------------------------------------------------- 4. swap
    if ($Restart -and (& $hooks.ServiceStatus) -eq 'Running') {
        Write-Output "Stopping     : service $ServiceName"
        $stopped = $true
        & $hooks.StopService
    }
    if (Test-Path -LiteralPath $speech) { [IO.Directory]::Move($speech, $old) }
    try { [IO.Directory]::Move($staging, $speech) }
    catch {
        if (Test-Path -LiteralPath $old) { [IO.Directory]::Move($old, $speech) }
        throw
    }
    Write-Output "Installed    : $speech"
    if (Test-Path -LiteralPath $old) {
        try { Remove-Item -LiteralPath $old -Recurse -Force }
        catch { Write-Warning "$old could not be removed completely ($($_.Exception.Message)); the next run does it." }
    }
}
finally {
    try {
        if ($stopped) {
            Write-Output "Starting     : service $ServiceName"
            & $hooks.StartService
        }
    }
    finally {
        if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
        if ($lock) { $lock.Dispose() }
    }
}

# ------------------------------------------------------------------ what is left to do

Write-Output ''
if (-not $stopped) {
    if ((& $hooks.ServiceStatus) -eq 'Running') {
        Write-Output 'The running service finds this by itself within a minute, no restart needed (after repeated failures'
        Write-Output "at its next attempt, up to 15 minutes; at once with Restart-Service $ServiceName, elevated)."
    }
    else { Write-Output "The service $ServiceName does not run; the speech services start with it." }
}
Write-Output "While the Docker containers whisper-svc and tts-svc hold their ports ($SpeechPorts), nothing is started here."
Write-Output 'Stop them once; the service takes over within a minute:'
Write-Output "    cd `"$repo\deploy`""
Write-Output '    docker compose --env-file ../.env stop whisper-svc tts-svc'
Write-Output "Check: the end of $DataRoot\logs\agent.log says 'whisper-svc ready' and 'tts-svc ready'."
Write-Output 'From now on the tray does not use the containers: Oyun modu closes and starts the services run here.'
Write-Output 'Exit and start the tray once if it was started before the last update of the service.'
