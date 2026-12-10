<#
.SYNOPSIS
    Starts the PC updater for the scheduled task "\ShadowAssistant\Shadow Assistant PC update"
    (docs/13 6.4, T12.7). Not meant to be run by hand: run update-pc.ps1 itself instead.

.DESCRIPTION
    install-pc.ps1 copies this file to the installation root (C:\Program Files\ShadowAssistant\
    update-launcher.ps1; Administrators and SYSTEM may write it, users only read it) and the
    task runs it as SYSTEM:
        powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<root>\update-launcher.ps1"
    The installation root is the folder this file is in.

    Not the bare current\scripts\update-pc.ps1: a run killed between removing and creating the
    "current" junction leaves no "current", and the next run must still reach an updater to roll
    that run back (its pending file). So: current's updater, else the one in the newest release
    folder (each was verified with its release; links are skipped). Exit 3 when there is none;
    otherwise the updater's own exit code.
#>
$root = $PSScriptRoot
$u = Join-Path $root 'current\scripts\update-pc.ps1'
if (-not (Test-Path -LiteralPath $u -PathType Leaf)) {
    $u = Get-ChildItem -LiteralPath (Join-Path $root 'releases') -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d+\.\d+(\.\d+)?$' -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'scripts\update-pc.ps1') -PathType Leaf) } |
        Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName 'scripts\update-pc.ps1' }
}
if (-not $u) { Write-Output "update-pc: no updater found under $root"; exit 3 }
& $u -Scheduled
exit $LASTEXITCODE
