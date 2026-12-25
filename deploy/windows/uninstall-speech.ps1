<#
.SYNOPSIS
    Turns off and removes the speech services installed by install-speech.ps1.

.DESCRIPTION
    Turns the speech host of the ShadowAgent service off (speech-host.json), removes
    C:\Program Files\ShadowAssistant\speech\ and prints the steps back to Docker. Must run
    elevated; -WhatIf runs without elevation and changes nothing. The prepared source folder,
    the logs and Docker are not touched.

.PARAMETER Restart
    Restart the ShadowAgent service. Needed while the speech services run, since their files
    are in use: without it they are only turned off, that is, not started again once they end.
.PARAMETER InstallRoot
    Tests only (SHADOW_UPDATE_TEST=1), as -DataRoot and -Platform.

.EXAMPLE
    .\uninstall-speech.ps1 -Restart
#>
#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch] $Restart,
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
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
$hooks = Get-SpeechHooks $Platform
$dryRun = [bool]$WhatIfPreference
if (-not (& $hooks.IsElevated)) {
    if ($dryRun) { Write-Warning 'Not elevated: fine for -WhatIf; a real run must be started as administrator.' }
    else { throw 'Run this script from an elevated PowerShell (Run as administrator), or add -WhatIf for a dry run.' }
}

$speech = Join-Path $InstallRoot 'speech'
$folders = @($speech, (Join-Path $InstallRoot 'speech.new'), (Join-Path $InstallRoot 'speech.old')) | Where-Object { Test-Path -LiteralPath $_ }
if (-not $folders) { Write-Output "$speech does not exist: nothing to remove." }
elseif ($dryRun) {
    Write-Output "Would turn off the speech host and remove: $($folders -join ', ')"
    if ($Restart) { Write-Output "Would restart: service $ServiceName" }
    Write-Output 'Dry run (-WhatIf): nothing is changed.'
    return
}
else {
    $lock = Lock-SpeechUpdater $DataRoot
    $stopped = $false
    try {
        # Off first: the service reads this before every start, so whatever happens below, it starts nothing more.
        if (Test-Path -LiteralPath $speech) { Write-SpeechSetting $speech $false ([ordered]@{}) }
        if ($Restart -and (& $hooks.ServiceStatus) -eq 'Running') {
            Write-Output "Stopping     : service $ServiceName"
            $stopped = $true
            & $hooks.StopService
        }
        $running = @(& $hooks.ProcessesIn $speech)
        if ($running.Count) {
            throw "The speech host is turned off and starts nothing more, but the speech services that run now go on (process $($running -join ', ')). Run this again with -Restart to stop them and remove the files."
        }
        foreach ($folder in $folders) { Remove-Item -LiteralPath $folder -Recurse -Force }
        Write-Output "Removed      : $($folders -join ', ')"
    }
    finally {
        try {
            if ($stopped) {
                Write-Output "Starting     : service $ServiceName"
                & $hooks.StartService
            }
        }
        finally { if ($lock) { $lock.Dispose() } }
    }
}

Write-Output ''
Write-Output 'Back to Docker (Docker Desktop must run):'
Write-Output "    cd `"$repo\deploy`""
Write-Output '    docker compose --env-file ../.env up -d whisper-svc tts-svc'
