<#
.SYNOPSIS
    Copies the PC Core's data folder to the Core on the Pi and checks the copy
    (T17.2 copy rehearsal, T23.2 step 3; docs/05-deploy.md section 7, "Copying
    the PC data to the Pi").

.DESCRIPTION
    1. Takes a consistent snapshot of the PC data folder into a new temporary
       folder (deploy/linux/data-manifest.mjs snapshot: the folder is read
       twice and copied only when both reads agree, retried while the running
       Core writes). The PC data folder is only read: the PC Core keeps running
       and nothing in its folder changes.
    2. Packs the snapshot as a .tar.gz and copies it, with import-data.sh and
       data-manifest.mjs, into a new private folder in the SSH account's home
       on the Pi.
    3. Runs import-data.sh there with sudo: the Pi Core is stopped, its data
       folder is renamed to <data>.bak-<UTC stamp> (the backup), the copy is
       put in its place for the Core's account, the Core is started again.
       The rehearsal flag (CORE_REHEARSAL) is not changed.
    4. Compares the snapshot with the data folder on the Pi: record counts and
       the sha256 of every file, as placed (must match) and after the Core
       started (informational: the running Core writes, e.g. a new conversation
       when a device reconnects).
    5. Removes the temporary folders on both sides (the archive holds
       conversations and memory). The Pi backup stays.

    Excluded by default (top-level names): android-signing (a signing key kept
    next to the data, not Core data) and dev (the development Core's state).
    The comparison runs on the snapshot, so excluded folders are not compared.

    -DryRun does steps 1, 2 and the archive check of step 3 (extracted into a
    temporary folder on the Pi), compares the snapshot with that extraction and
    changes nothing on the Pi.

    Exit code 0 when the placed copy matches the snapshot, 1 otherwise.

.PARAMETER PiHost     SSH destination of the Pi (host alias or user@host); the account needs sudo.
.PARAMETER DataDir    PC data folder. Default: the Core's rule (docs/05 "Data folder"), as the backup resolves it.
.PARAMETER Exclude    Top-level names left out. Default: android-signing, dev.
.PARAMETER DryRun     Check everything, change nothing on the Pi.
.PARAMETER NoStart    Leave the Pi Core stopped after placing the copy.
.PARAMETER KeepCopy   Keep the local temporary folder (snapshot, archive, manifests) and print its path.
.PARAMETER RepoRoot   Repository root (for .env). Default: two levels above this script.

.EXAMPLE
    .\deploy\windows\copy-data-to-pi.ps1 -PiHost <pi> -DryRun
    .\deploy\windows\copy-data-to-pi.ps1 -PiHost <pi>
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)] [string] $PiHost,
    [string] $DataDir,
    [string[]] $Exclude = @('android-signing', 'dev'),
    [switch] $DryRun,
    [switch] $NoStart,
    [switch] $KeepCopy,
    [string] $RepoRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Invoke-Native([string] $What, [scriptblock] $Command) {
    & $Command
    if ($LASTEXITCODE -ne 0) { throw "$What failed (exit code $LASTEXITCODE)" }
}

. (Join-Path $PSScriptRoot '..\backup\backup-common.ps1')
if (-not $RepoRoot) { $RepoRoot = Join-Path $PSScriptRoot '..\..' }
$RepoRoot = [IO.Path]::GetFullPath($RepoRoot)
$linuxDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\linux'))
$manifestJs = Join-Path $linuxDir 'data-manifest.mjs'
$importSh = Join-Path $linuxDir 'import-data.sh'
foreach ($f in @($manifestJs, $importSh)) { if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "Missing: $f" } }
if ($PiHost -notmatch '^[A-Za-z0-9_.@-]+$') { throw "PiHost must be an SSH alias or user@host: $PiHost" }

$node = (Get-Command node -ErrorAction Stop).Source
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (-not (Test-Path -LiteralPath $tar)) { $tar = (Get-Command tar -ErrorAction Stop).Source }

$resolved = Resolve-ShadowDataDir $DataDir (Read-ShadowDotEnv $RepoRoot) $RepoRoot
$source = $resolved.Path
Write-Host ("data folder (PC): {0} (from {1})" -f $source, $resolved.Source)
if (-not (Test-Path -LiteralPath $source -PathType Container)) { throw "PC data folder does not exist: $source" }
$excludeArg = ($Exclude | Where-Object { $_ }) -join ','
Write-Host "excluded: $(if ($excludeArg) { $excludeArg } else { '(none)' })"

$stamp = [datetime]::UtcNow.ToString('yyyyMMdd-HHmmss')
$work = Join-Path ([IO.Path]::GetTempPath()) "shadow-data-copy-$stamp"
$snap = Join-Path $work 'data'
$pcManifest = Join-Path $work 'pc.json'
$archive = Join-Path $work 'data.tar.gz'
$remote = $null
$exitCode = 1
New-Item -ItemType Directory -Path $work | Out-Null
try {
    # 1. Snapshot (reads the PC folder only).
    # Node writes the manifest file itself (UTF-8): no console code page in between.
    $snapArgs = @($manifestJs, 'snapshot', $source, $snap, '--out', $pcManifest)
    if ($excludeArg) { $snapArgs += @('--exclude', $excludeArg) }
    & $node @snapArgs
    if ($LASTEXITCODE -ne 0) { throw "snapshot failed (exit code $LASTEXITCODE)" }
    Write-Host "snapshot: $snap"

    # 2. Pack and copy.
    Invoke-Native 'tar' { & $tar -czf $archive -C $snap . }
    $made = (& ssh -- $PiHost 'mktemp -d "$HOME/shadow-data-import.XXXXXX"' | Select-Object -Last 1)
    $mkExit = $LASTEXITCODE
    # Only a path of the expected shape is ever removed in the cleanup below.
    if ($made -match '^/[A-Za-z0-9_./-]+/shadow-data-import\.[A-Za-z0-9]{6}$') { $remote = $made }
    if ($mkExit -ne 0 -or -not $remote) { throw "could not make the folder on the Pi (ssh exit code $mkExit)" }
    Invoke-Native 'scp' { & scp -q -- $archive $importSh $manifestJs "${PiHost}:$remote/" }

    # 3. Import with sudo (-t: sudo may ask for a password).
    $importArgs = "--archive $remote/data.tar.gz --out $remote"
    if ($DryRun) { $importArgs += ' --dry-run' }
    if ($NoStart) { $importArgs += ' --no-start' }
    & ssh -t -- $PiHost "sudo bash $remote/import-data.sh $importArgs"
    $importExit = $LASTEXITCODE
    if ($importExit -ne 0) { Write-Warning "import-data.sh ended with exit code $importExit" }

    # 4. Compare.
    # The check is pi-staged (dry run) or pi-placed; pi-before and pi-started are for information.
    $names = if ($DryRun) { @('pi-staged') } elseif ($NoStart) { @('pi-before', 'pi-placed') } else { @('pi-before', 'pi-placed', 'pi-started') }
    foreach ($n in $names) {
        $local = Join-Path $work "$n.json"
        # A missing file is expected (pi-before on a first copy, anything after a failed import):
        # Windows PowerShell 5.1 would turn scp's redirected stderr into a terminating error under 'Stop'.
        $ErrorActionPreference = 'Continue'
        & scp -q -- "${PiHost}:$remote/$n.json" $local 2>$null
        $scpExit = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        if ($scpExit -ne 0) {
            if ($n -ne 'pi-before') { Write-Warning "no $n.json from the Pi" }
            continue
        }
        Write-Host ''
        Write-Host "=== PC snapshot vs Pi ($n) ==="
        if ($n -eq 'pi-before') { Write-Host "(the Pi's previous data folder: files 'only in Pi' are not carried over; they stay in the backup)" }
        & $node $manifestJs compare $pcManifest $local --labels "PC,Pi"
        $match = ($LASTEXITCODE -eq 0)
        if ($n -in @('pi-staged', 'pi-placed') -and $match -and $importExit -eq 0) { $exitCode = 0 }
        if ($n -eq 'pi-started' -and -not $match) {
            Write-Host 'Note: differences after the start are what the Pi Core wrote once running (e.g. a device that reconnected starts a new conversation); the placed copy above is the check.'
        }
    }
}
finally {
    if ($remote) {
        & ssh -- $PiHost "rm -rf -- '$remote'"
        if ($LASTEXITCODE -ne 0) { Write-Warning "could not remove $remote on the Pi; remove it by hand" }
    }
    if ($KeepCopy) { Write-Host "local copy kept: $work (holds private data; delete it when done)" }
    else { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}
exit $exitCode
