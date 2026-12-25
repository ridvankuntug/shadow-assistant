<#
.SYNOPSIS
    Assembles, checks and zips the PC release package (service + tray) and writes SHA256SUMS.
    Used by .github/workflows/pc.yml (job "Code-sign and pack"); docs/05 section 8 "Release packages (T12.4)".

.DESCRIPTION
    Package shadow-pc-<version>.zip, one top-level folder shadow-pc-<version>\:

        VERSION      <version> (X.Y.<n>), one line, LF
        service\     dotnet publish of deploy\windows\agent\src\ShadowAgent (ShadowAgent.exe, ...)
        tray\        dotnet publish of deploy\windows\tray\src\ShadowTray (ShadowTray.exe, ...)
        scripts\     the install scripts (list below)

    service\ and tray\ are exactly what install-agent.ps1 takes as -PublishDir and
    -TrayPublishDir, so from the unpacked folder:
        scripts\install-agent.ps1 -PublishDir ..\service -TrayPublishDir ..\tray ...
    The checks are the installer's own: both executables present, both DLLs report <version>
    as ProductVersion, and no file both folders hold differs (Get-PublishClash).

    The public key deploy\windows\pc-release.pub is not packed: the PC must never take its
    trust root from the package it verifies (docs/13 6.4).

    SHA256SUMS: "<sha256>  shadow-pc-<version>.zip" (lowercase hex, two spaces, LF), the
    format of `sha256sum`, so `sha256sum -c SHA256SUMS` checks it.

    Fails (exit 1) on any missing file, a version mismatch, a clash, a reparse point (link,
    junction) in the package, or an existing output.
.EXAMPLE
    pwsh -NoProfile -File .github/scripts/pc-package.ps1 -Version 0.2.7 -ServiceDir $svc -TrayDir $tray -ScriptsDir deploy/windows -StageDir $stage -OutDir $out
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Version,
    [Parameter(Mandatory)] [string] $ServiceDir,
    [Parameter(Mandatory)] [string] $TrayDir,
    [Parameter(Mandatory)] [string] $ScriptsDir,
    [Parameter(Mandatory)] [string] $StageDir,
    [Parameter(Mandatory)] [string] $OutDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# The scripts T12.5 / T12.6 need to install or update from the package: the updater
# (update-pc.ps1, with pc-release-common.ps1) is installed from here into each release folder.
# Not packed: install-pc.ps1 (the first install runs from the repository clone and trusts the
# repository's public key, never a package's own installer), the test scripts, run-core.ps1 (manual Core fallback from the repository),
# copy-data-to-pi.ps1 (one-off move to the Pi).
$PackedScripts = @(
    'agent-common.ps1'
    'install-agent.ps1'
    'uninstall-agent.ps1'
    'install-core-task.ps1'
    'uninstall-core-task.ps1'
    'pc-release-common.ps1'
    'update-pc.ps1'
)

function Fail([string] $Message) {
    Write-Output "::error::$Message"
    exit 1
}

if ($Version -notmatch '^\d{1,6}\.\d{1,6}\.\d{1,6}$') { Fail "Version must be X.Y.<n> (got '$Version')" }
foreach ($dir in @($ServiceDir, $TrayDir, $ScriptsDir)) {
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { Fail "$dir is not a folder" }
}

$name = "shadow-pc-$Version"
$StageDir = [IO.Path]::GetFullPath($StageDir)
$OutDir = [IO.Path]::GetFullPath($OutDir)
$root = Join-Path $StageDir $name
$zip = Join-Path $OutDir "$name.zip"
$sums = Join-Path $OutDir 'SHA256SUMS'
if (Test-Path -LiteralPath $root) { Fail "$root exists already" }
if ((Test-Path -LiteralPath $zip) -or (Test-Path -LiteralPath $sums)) { Fail "$OutDir already holds a package or SHA256SUMS" }
New-Item -ItemType Directory -Path $root, $OutDir -Force | Out-Null

# ---------------------------------------------------------------- assemble
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText((Join-Path $root 'VERSION'), "$Version`n", $utf8)
Copy-Item -LiteralPath ([IO.Path]::GetFullPath($ServiceDir)) -Destination (Join-Path $root 'service') -Recurse
Copy-Item -LiteralPath ([IO.Path]::GetFullPath($TrayDir)) -Destination (Join-Path $root 'tray') -Recurse
$scriptsOut = New-Item -ItemType Directory -Path (Join-Path $root 'scripts')
foreach ($f in $PackedScripts) {
    $src = Join-Path $ScriptsDir $f
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { Fail "$src is missing" }
    Copy-Item -LiteralPath $src -Destination $scriptsOut.FullName
}

# ---------------------------------------------------------------- check
foreach ($f in @('VERSION', 'service\ShadowAgent.exe', 'service\ShadowAgent.dll', 'tray\ShadowTray.exe', 'tray\ShadowTray.dll',
        'tray\WebView2Loader.dll', 'tray\onnxruntime.dll', 'tray\wakeword\melspectrogram.onnx', 'tray\wakeword\embedding_model.onnx')) {
    if (-not (Test-Path -LiteralPath (Join-Path $root $f) -PathType Leaf)) { Fail "package is missing $f" }
}
# A "Hey Shadow" model is never part of a package: it comes from the Core (docs/20).
$model = @(Get-ChildItem -LiteralPath $root -Recurse -Force -File | Where-Object { $_.Name -like 'hey_shadow*' -or $_.Name -eq 'negatives.i8' })
if ($model.Count) { Fail "package holds a wake word model: $($model[0].FullName)" }
foreach ($dll in @('service\ShadowAgent.dll', 'tray\ShadowTray.dll')) {
    # install-agent.ps1 reads the release version from here (ProductVersion = InformationalVersion).
    $reported = (Get-Item -LiteralPath (Join-Path $root $dll)).VersionInfo.ProductVersion
    if ($reported) { $reported = $reported.Trim() }
    if ($reported -ne $Version) { Fail "$dll reports version '$reported', expected '$Version'" }
}
$links = @(Get-ChildItem -LiteralPath $root -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
if ($links.Count) { Fail "package holds a link or junction: $($links[0].FullName)" }
# The installer's own check (agent-common.ps1, dot-sourced: definitions only).
. (Join-Path $root 'scripts\agent-common.ps1')
$clash = Get-PublishClash (Join-Path $root 'service') (Join-Path $root 'tray')
if ($clash) { Fail $clash }

# ---------------------------------------------------------------- zip and checksum
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($root, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
[IO.File]::WriteAllText($sums, "$hash  $name.zip`n", [Text.Encoding]::ASCII)
Write-Output "package: $zip"
Get-Content -LiteralPath $sums
