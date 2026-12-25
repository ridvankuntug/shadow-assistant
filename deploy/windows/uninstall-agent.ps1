<#
.SYNOPSIS
    Removes the Shadow Assistant PC agent service ("ShadowAgent").

.DESCRIPTION
    Undoes install-agent.ps1. Must run elevated; -WhatIf runs without elevation and
    changes nothing.

    Always:
      - stops the service (it sends agent_bye "stopping" to the Core) and deletes it;
      - removes the account right SeShutdownPrivilege from the service SID
        NT SERVICE\ShadowAgent (the logon account, NT AUTHORITY\LocalService, was given
        nothing and is left alone);
      - removes the event log source "ShadowAgent" (past entries stay in the log).
      - removes the PC updater's scheduled task "\ShadowAssistant\Shadow Assistant PC update"
        (install-pc.ps1).
    Only when asked:
      -RemoveFiles  the "current" junction, releases\ and the updater task's launcher
                    update-launcher.ps1 (install-pc.ps1) under Program Files\ShadowAssistant,
                    the installed tray included: exit the tray first (a running exe cannot
                    be deleted) and point its sign-in task elsewhere or remove it
                    (uninstall-core-task.ps1). Also the speech services installed there by
                    install-speech.ps1 (speech\). The folder itself is kept while anything else
                    is in it (later releases also hold the updater);
      -RemoveData   %ProgramData%\ShadowAssistant\agent\ (agent.json and the token);
      -RemoveLogs   %ProgramData%\ShadowAssistant\logs\.

.PARAMETER InstallRoot
    Default: C:\Program Files\ShadowAssistant.
    The data folder is always %ProgramData%\ShadowAssistant, as in install-agent.ps1.

.EXAMPLE
    .\uninstall-agent.ps1 -WhatIf
.EXAMPLE
    .\uninstall-agent.ps1 -RemoveFiles -RemoveData
#>
#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string] $InstallRoot,
    [switch] $RemoveFiles,
    [switch] $RemoveData,
    [switch] $RemoveLogs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')

if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramFiles 'ShadowAssistant' }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$DataRoot = Join-Path $env:ProgramData 'ShadowAssistant'

$dryRun = [bool]$WhatIfPreference
if (-not (Test-Elevated)) {
    if ($dryRun) { Write-Warning 'Not elevated: fine for -WhatIf; a real run must be started as administrator.' }
    else { throw 'Run this script from an elevated PowerShell (Run as administrator), or add -WhatIf for a dry run.' }
}
if ($dryRun) { Write-Output 'Dry run (-WhatIf): nothing is changed.' }

# Before anything is changed: a tray running from the installation holds its files.
if ($RemoveFiles) {
    $running = @(Get-TrayProcessesIn @((Join-Path $InstallRoot 'releases'), (Join-Path $InstallRoot 'current')))
    if ($running) { throw "A tray runs from $InstallRoot (process $($running -join ', ')): exit it first (tray menu: Cikis), then run again." }
}

$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if (-not $svc) {
    Write-Output "Service $ServiceName is not installed."
}
else {
    if ($svc.Status -ne 'Stopped' -and $PSCmdlet.ShouldProcess($ServiceName, 'Stop service (agent_bye stopping)')) {
        Stop-Service -Name $ServiceName
        (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    }
    Invoke-Sc @('delete', $ServiceName)
    if (-not $dryRun) { Write-Output "Deleted service $ServiceName." }
}

# The updater's task (install-pc.ps1): without the service it has nothing to update.
$updaterTask = Get-ScheduledTask -TaskName $UpdaterTaskName -TaskPath $UpdaterTaskPath -ErrorAction SilentlyContinue
if (-not $updaterTask) {
    Write-Output "Task $UpdaterTaskPath$UpdaterTaskName is not registered."
}
elseif ($PSCmdlet.ShouldProcess("$UpdaterTaskPath$UpdaterTaskName", 'Unregister scheduled task (PC updater)')) {
    if ($updaterTask.State -eq 'Running') { Stop-ScheduledTask -TaskName $UpdaterTaskName -TaskPath $UpdaterTaskPath }
    Unregister-ScheduledTask -TaskName $UpdaterTaskName -TaskPath $UpdaterTaskPath -Confirm:$false
    Write-Output "Removed $UpdaterTaskPath$UpdaterTaskName."
}

if ($PSCmdlet.ShouldProcess($ServiceSidName, 'Remove account right SeShutdownPrivilege (LSA)')) {
    Set-AccountRight -Sid (Get-ServiceSid $ServiceName) -Right 'SeShutdownPrivilege'
}
if ($PSCmdlet.ShouldProcess("Application log, source $ServiceName", 'Remove event log source')) {
    Unregister-AgentEventSource
}

if ($RemoveFiles) {
    $current = Join-Path $InstallRoot 'current'
    $releases = Join-Path $InstallRoot 'releases'
    if ((Test-Path -LiteralPath $current) -and $PSCmdlet.ShouldProcess($current, 'Remove junction')) { Remove-Junction $current }
    if ((Test-Path -LiteralPath $releases) -and $PSCmdlet.ShouldProcess($releases, 'Remove releases')) {
        Remove-Item -LiteralPath $releases -Recurse -Force
    }
    # install-speech.ps1's folder, and what an interrupted run of it left. The service that ran
    # programs from it is gone by now, and they ended with it.
    foreach ($name in @('speech', 'speech.new', 'speech.old')) {
        $speech = Join-Path $InstallRoot $name
        if ((Test-Path -LiteralPath $speech) -and $PSCmdlet.ShouldProcess($speech, 'Remove the speech services')) {
            Remove-Item -LiteralPath $speech -Recurse -Force
        }
    }
    $launcher = Join-Path $InstallRoot 'update-launcher.ps1'
    if ((Test-Path -LiteralPath $launcher) -and $PSCmdlet.ShouldProcess($launcher, 'Remove the updater task''s launcher')) {
        Remove-Item -LiteralPath $launcher -Force
    }
    if ((Test-Path -LiteralPath $InstallRoot) -and -not (Get-ChildItem -LiteralPath $InstallRoot -Force) -and
        $PSCmdlet.ShouldProcess($InstallRoot, 'Remove empty folder')) {
        Remove-Item -LiteralPath $InstallRoot -Force
    }
}
if ($RemoveData) {
    $agentDir = Join-Path $DataRoot 'agent'
    if ((Test-Path -LiteralPath $agentDir) -and $PSCmdlet.ShouldProcess($agentDir, 'Remove settings and token')) {
        Remove-Item -LiteralPath $agentDir -Recurse -Force
    }
}
if ($RemoveLogs) {
    $logDir = Join-Path $DataRoot 'logs'
    if ((Test-Path -LiteralPath $logDir) -and $PSCmdlet.ShouldProcess($logDir, 'Remove logs')) {
        Remove-Item -LiteralPath $logDir -Recurse -Force
    }
}
