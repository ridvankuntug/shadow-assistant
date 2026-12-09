<#
.SYNOPSIS
    Tests of the PC release verification (pc-release-common.ps1) and the PC updater
    (update-pc.ps1). No elevation; nothing outside a temporary folder is changed.

.DESCRIPTION
    The updater runs against a temporary install root and data root (SHADOW_UPDATE_TEST=1),
    a release folder laid out like GitHub's, a key made here with openssl (Git for Windows
    ships it) and a fake service (-Platform): it "starts" by writing health.json for the
    release "current" points to, unless that release is set to fail. Never the real service,
    the event log, the scheduled tasks, Program Files or ProgramData.

    Exit code 0 when everything passes.
.EXAMPLE
    powershell -NoProfile -File .\test-pc-update.ps1
    pwsh -NoProfile -File .\test-pc-update.ps1
#>
#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')
. (Join-Path $PSScriptRoot 'pc-release-common.ps1')
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$script:failed = 0
function Test([string] $Name, [scriptblock] $Body) {
    try { & $Body; Write-Output "ok   $Name" }
    catch { $script:failed++; Write-Output "FAIL $Name : $($_.Exception.Message)" }
}
function Assert([bool] $Condition, [string] $What) { if (-not $Condition) { throw $What } }

function New-TempDir {
    $d = Join-Path ([IO.Path]::GetTempPath()) ('shadow-pc-update-test-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
    New-Item -ItemType Directory -Path $d | Out-Null
    return $d
}

# Removes a test folder; junctions first (Remove-Item -Recurse would follow them on 5.1).
function Remove-TestDir([string] $Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { return }
    Get-ChildItem -LiteralPath $Dir -Recurse -Force -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
        ForEach-Object { [IO.Directory]::Delete($_.FullName, $false) }
    Remove-Item -LiteralPath $Dir -Recurse -Force
}

# ------------------------------------------------------------------ openssl and keys

$openssl = $null
$cmd = Get-Command openssl -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($cmd) { $openssl = $cmd.Source }
foreach ($candidate in @("$env:ProgramFiles\Git\usr\bin\openssl.exe", "$env:ProgramFiles\Git\mingw64\bin\openssl.exe")) {
    if (-not $openssl -and (Test-Path -LiteralPath $candidate)) { $openssl = $candidate }
}
if (-not $openssl) { Write-Output 'FAIL openssl not found (Git for Windows ships it); the tests need it to make a key'; exit 1 }

function Invoke-OpenSsl([string[]] $Arguments) {
    $ErrorActionPreference = 'Continue'
    $out = & $openssl @Arguments 2>&1 | Out-String -Width 4096
    if ($LASTEXITCODE -ne 0) { throw "openssl $($Arguments -join ' ') failed: $out" }
}

$work = New-TempDir
$keyDir = Join-Path $work 'keys'
New-Item -ItemType Directory -Path $keyDir | Out-Null
function New-Key([string] $Name, [string] $Curve = 'prime256v1') {
    $private = Join-Path $keyDir "$Name.key"
    Invoke-OpenSsl @('ecparam', '-name', $Curve, '-genkey', '-noout', '-out', $private)
    Invoke-OpenSsl @('pkey', '-in', $private, '-pubout', '-out', (Join-Path $keyDir "$Name.pub"))
    return $private
}
$key = New-Key 'release'
$pub = Join-Path $keyDir 'release.pub'
$otherKey = New-Key 'other'
$otherPub = Join-Path $keyDir 'other.pub'
[void](New-Key 'p384' 'secp384r1')

function New-Signature([string] $Private, [string] $File, [string] $Out) {
    Invoke-OpenSsl @('dgst', '-sha256', '-sign', $Private, '-out', $Out, $File)
}

# ------------------------------------------------------------------ signature and key

$data = [Text.Encoding]::ASCII.GetBytes("0123  shadow-pc-0.2.7.zip`n")
$dataFile = Join-Path $work 'data'
[IO.File]::WriteAllBytes($dataFile, $data)
New-Signature $key $dataFile (Join-Path $work 'data.sig')
$sig = [IO.File]::ReadAllBytes((Join-Path $work 'data.sig'))

Test 'signature: valid with the right key' {
    Assert (Test-PcSignature $data $sig $pub) 'valid signature refused'
}

Test 'signature: changed data, another key' {
    $changed = [byte[]]$data.Clone(); $changed[0] = 0x31
    Assert (-not (Test-PcSignature $changed $sig $pub)) 'changed data accepted'
    Assert (-not (Test-PcSignature $data $sig $otherPub)) 'other key accepted'
}

Test 'signature: malformed DER is refused, never thrown' {
    $p1363 = ConvertFrom-PcDerSignature $sig
    Assert ($p1363.Length -eq 64) 'P1363 length'
    $bad = @(
        [byte[]]@(),
        ([byte[]]$sig + [byte[]]@(0)),                     # trailing byte
        ([byte[]]@(0x31) + [byte[]]$sig[1..($sig.Length - 1)]),  # not a SEQUENCE
        $p1363                                              # raw r||s, not DER
    )
    foreach ($b in $bad) { Assert (-not (Test-PcSignature $data $b $pub)) "malformed signature accepted ($($b.Length) bytes)" }
}

Test 'DER: non-minimal, negative, zero, long length form' {
    $one = [byte[]](@(0) * 31 + @(1))
    $cases = @{
        'non-minimal' = [byte[]](0x30, 0x08, 0x02, 0x02, 0x00, 0x01, 0x02, 0x02, 0x00, 0x01)
        'negative'    = [byte[]](0x30, 0x06, 0x02, 0x01, 0x81, 0x02, 0x01, 0x01)
        'zero'        = [byte[]](0x30, 0x06, 0x02, 0x01, 0x00, 0x02, 0x01, 0x01)
        'long form'   = [byte[]](0x30, 0x81, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01)
        'too long'    = [byte[]](@(0x30, 0x24, 0x02, 0x22, 0x01) + @(1) * 33 + @(0x02, 0x01, 0x01))
    }
    foreach ($k in $cases.Keys) {
        $threw = $false
        try { [void](ConvertFrom-PcDerSignature $cases[$k]) } catch { $threw = $true }
        Assert $threw "$k accepted"
    }
    $ok = ConvertFrom-PcDerSignature ([byte[]](0x30, 0x07, 0x02, 0x02, 0x00, 0x80, 0x02, 0x01, 0x01))
    Assert ($ok[31] -eq 0x80 -and $ok[63] -eq 1 -and $ok[0] -eq 0) 'leading zero before a high bit not handled'
    [void]$one
}

Test 'key: missing, two blocks, text around, private key, P-384 are refused (throw)' {
    $pem = [IO.File]::ReadAllText($pub)
    $cases = @{
        'two blocks'   = $pem + $pem
        'text before'  = "comment`n" + $pem
        'text after'   = $pem + "trailing`n"
        'private key'  = [IO.File]::ReadAllText($key)
        'P-384'        = [IO.File]::ReadAllText((Join-Path $keyDir 'p384.pub'))
        'bad base64'   = $pem -replace 'MFkw', 'M!kw'
    }
    foreach ($k in $cases.Keys) {
        $f = Join-Path $work "key-$($k -replace ' ', '-').pub"
        [IO.File]::WriteAllText($f, $cases[$k])
        $threw = $false
        try { [void](Test-PcSignature $data $sig $f) } catch { $threw = $true }
        Assert $threw "$k accepted"
    }
    $threw = $false
    try { [void](Test-PcSignature $data $sig (Join-Path $work 'missing.pub')) } catch { $threw = $true }
    Assert $threw 'missing key accepted'
    # CRLF line ends (a key copied through Windows tools) are fine.
    $crlf = Join-Path $work 'crlf.pub'
    [IO.File]::WriteAllText($crlf, ($pem -replace "`r?`n", "`r`n"))
    Assert (Test-PcSignature $data $sig $crlf) 'CRLF key refused'
}

Test 'SHA256SUMS: the line for the name, exactly once' {
    $h = 'a' * 64
    $sums = [Text.Encoding]::ASCII.GetBytes("$h  shadow-pc-0.2.7.zip`n")
    Assert ((Get-PcSumFor $sums 'shadow-pc-0.2.7.zip') -eq $h) 'hash not found'
    $threw = $false
    try { [void](Get-PcSumFor ([Text.Encoding]::ASCII.GetBytes("$h  shadow-pc-0.2.7.zip`n$h  shadow-pc-0.2.7.zip`n")) 'shadow-pc-0.2.7.zip') } catch { $threw = $true }
    Assert $threw 'listed twice accepted'
    $threw = $false
    try { [void](Get-PcSumFor $sums 'shadow-pc-0.2.6.zip') } catch { $threw = $true }
    Assert $threw 'missing name accepted'
}

Test 'release choice: same X.Y only, newer only, failed skipped, local build takes any n' {
    $v = @('0.3.0', '0.2.9', '0.2.8', '0.2.7', '0.2.5', '1.2.10')
    $r = Select-PcRelease $v '0.2' 7 @('0.2.9')
    Assert ($r.Version -eq '0.2.8') "chose $($r.Version)"
    Assert (@($r.Skipped).Count -eq 1) 'skip not reported'
    Assert ($null -eq (Select-PcRelease $v '0.2' 9 @()).Version) 'older or same chosen'
    Assert ((Select-PcRelease $v '0.2' -1 @()).Version -eq '0.2.9') 'local build'
    Assert ((Select-PcRelease $v '1.2' 9 @()).Version -eq '1.2.10') 'numeric order'
}

Test 'HTTPS get: no answer is 0, never an exception; http:// is refused' {
    $out = Join-Path $work 'nothing'
    Assert ((Invoke-PcHttpGet 'https://127.0.0.1:1/' $out 100 5) -eq 0) 'unreachable host'
    $threw = $false
    try { [void](Invoke-PcHttpGet 'http://127.0.0.1:1/' $out 100 5) } catch { $threw = $true }
    Assert $threw 'plain http accepted'
}

# ------------------------------------------------------------------ packages and a release folder

$scriptsToPack = @('agent-common.ps1', 'install-agent.ps1', 'uninstall-agent.ps1', 'install-core-task.ps1',
    'uninstall-core-task.ps1', 'pc-release-common.ps1', 'update-pc.ps1')

# shadow-pc-<v>.zip with fake executables (the updater never runs them; the fake service
# "starts" them) and the real scripts. -Mutate changes the staged folder before zipping.
function New-Package([string] $Version, [string] $OutDir, [scriptblock] $Mutate) {
    $stage = Join-Path $work ('stage-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    $root = Join-Path $stage "shadow-pc-$Version"
    foreach ($d in @('service', 'tray', 'scripts')) { New-Item -ItemType Directory -Path (Join-Path $root $d) -Force | Out-Null }
    [IO.File]::WriteAllText((Join-Path $root 'VERSION'), "$Version`n")
    foreach ($f in @('ShadowAgent.exe', 'ShadowAgent.dll')) { [IO.File]::WriteAllText((Join-Path $root "service\$f"), "service $Version $f") }
    foreach ($f in @('ShadowTray.exe', 'ShadowTray.dll')) { [IO.File]::WriteAllText((Join-Path $root "tray\$f"), "tray $Version $f") }
    foreach ($d in @('service', 'tray')) { [IO.File]::WriteAllText((Join-Path $root "$d\Shadow.Pipe.dll"), "pipe $Version") }
    foreach ($s in $scriptsToPack) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $s) -Destination (Join-Path $root 'scripts') }
    if ($Mutate) { & $Mutate $root }
    $zip = Join-Path $OutDir "shadow-pc-$Version.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory($root, $zip, [IO.Compression.CompressionLevel]::Fastest, $true)
    Remove-Item -LiteralPath $stage -Recurse -Force
    return $zip
}

# The three assets of pc-v<Version> in <Source>\pc-v<Version>\; -SignWith another key, or
# -AfterSign to change the zip after SHA256SUMS was made.
function Publish-Release([string] $Source, [string] $Version, [string] $SignWith = $key, [scriptblock] $Mutate, [switch] $CorruptZip) {
    $dir = Join-Path $Source "pc-v$Version"
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $zip = New-Package $Version $dir $Mutate
    $sums = Join-Path $dir 'SHA256SUMS'
    [IO.File]::WriteAllText($sums, "$(Get-PcFileSha256 $zip)  shadow-pc-$Version.zip`n", [Text.Encoding]::ASCII)
    New-Signature $SignWith $sums (Join-Path $dir 'SHA256SUMS.sig')
    if ($CorruptZip) { $b = [IO.File]::ReadAllBytes($zip); $b[$b.Length - 30] = $b[$b.Length - 30] -bxor 0xff; [IO.File]::WriteAllBytes($zip, $b) }
}

function Write-ReleaseList([string] $Source, [object[]] $Releases) {
    $items = foreach ($r in $Releases) {
        if ($r -is [string]) { @{ tag_name = "pc-v$r"; draft = $false; prerelease = $false } } else { $r }
    }
    [IO.File]::WriteAllText((Join-Path $Source 'releases.json'), (ConvertTo-Json @($items) -Depth 3))
}

# A machine with release $Installed in releases\ and "current" on it, health.json written by it,
# the public key in updater\. Returns the paths.
function New-Machine([string] $Installed = '0.2.5', [string[]] $OlderReleases = @()) {
    $t = New-TempDir
    $m = @{
        Dir = $t; Install = Join-Path $t 'pf'; Data = Join-Path $t 'pd'; Source = Join-Path $t 'src'
    }
    $m.Releases = Join-Path $m.Install 'releases'
    $m.Current = Join-Path $m.Install 'current'
    $m.State = Join-Path $m.Data 'updater'
    $m.Health = Join-Path $m.Data 'agent\health.json'
    foreach ($d in @($m.Source, (Join-Path $m.Data 'agent'), (Join-Path $m.Data 'logs'), $m.State)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    foreach ($v in @($OlderReleases) + @($Installed)) {
        $r = Join-Path $m.Releases $v
        New-Item -ItemType Directory -Path $r -Force | Out-Null
        foreach ($f in @('ShadowAgent.exe', 'ShadowTray.exe')) { [IO.File]::WriteAllText((Join-Path $r $f), "$v $f") }
    }
    New-Item -ItemType Junction -Path $m.Current -Target (Join-Path $m.Releases $Installed) | Out-Null
    Write-Health $m $Installed
    Copy-Item -LiteralPath $pub -Destination (Join-Path $m.State 'pc-release.pub')
    return $m
}

function Write-Health($M, [string] $Version) {
    [IO.File]::WriteAllText($M.Health, "{`"version`":`"$Version`",`"started`":true,`"time`":`"2026-12-09T10:00:00Z`"}`n")
}

function Get-CurrentName($M) {
    if (-not (Test-Path -LiteralPath $M.Current)) { return $null }
    return Split-Path -Leaf ([string](@((Get-Item -LiteralPath $M.Current -Force).Target)[0]))
}

# The fake service and the rest of the platform. $global:PcTestSvc holds its state.
function New-FakePlatform($M, [string[]] $FailVersions = @(), [hashtable] $TrayFolders = @{}) {
    $global:PcTestSvc = @{ Status = 'Running'; Fail = $FailVersions; Events = New-Object Collections.Generic.List[string]; Stops = 0; Starts = 0; Machine = $M; Trays = $TrayFolders; Acl = New-Object Collections.Generic.List[string] }
    return @{
        IsElevated      = { $true }
        ServiceStatus   = { $global:PcTestSvc.Status }
        StopService     = { $global:PcTestSvc.Stops++; $global:PcTestSvc.Status = 'Stopped' }
        StartService    = {
            $global:PcTestSvc.Starts++
            $global:PcTestSvc.Status = 'Running'
            $name = Get-CurrentName $global:PcTestSvc.Machine
            if ($global:PcTestSvc.Fail -notcontains $name) { Write-Health $global:PcTestSvc.Machine $name }
        }
        WriteEvent      = { param($Type, $Id, $Message) $global:PcTestSvc.Events.Add("$Type $Id $Message") }
        TrayProcessesIn = { param([string[]] $Folders) foreach ($f in $Folders) { if ($global:PcTestSvc.Trays.ContainsKey((Split-Path -Leaf $f))) { $global:PcTestSvc.Trays[(Split-Path -Leaf $f)] } } }
        AclProblem      = { param($Path, $Grants) $null }
        SetFolderAcl    = { param($Path, $Grants) $global:PcTestSvc.Acl.Add("$Path|$(Format-AclGrants $Grants)") }
    }
}

$updater = Join-Path $PSScriptRoot 'update-pc.ps1'
$env:SHADOW_UPDATE_TEST = '1'

function Invoke-Updater($M, [string] $Mode, [hashtable] $Platform, [int] $Timeout = 2) {
    $splat = @{ InstallRoot = $M.Install; DataRoot = $M.Data; Source = $M.Source; Platform = $Platform; HealthTimeoutSeconds = $Timeout }
    $splat[$Mode] = $true
    $global:LASTEXITCODE = 0
    $out = & $updater @splat *>&1 | Out-String -Width 4096
    return @{ Out = $out; Code = $LASTEXITCODE }
}

function Assert-Untouched($M, $Result, [string] $Version = '0.2.5') {
    Assert ((Get-CurrentName $M) -eq $Version) "current moved to $(Get-CurrentName $M): $($Result.Out)"
    Assert ($global:PcTestSvc.Stops -eq 0) "service stopped: $($Result.Out)"
    Assert (-not (Test-Path -LiteralPath (Join-Path $M.Releases '0.2.7'))) "release unpacked: $($Result.Out)"
    Assert (-not (Test-Path -LiteralPath (Join-Path $M.State 'pending'))) 'pending left'
}

# ------------------------------------------------------------------ updater runs

Test 'update: newest of the same X.Y installed, junction switched, release complete, old ones pruned' {
    $m = New-Machine '0.2.5' @('0.2.1', '0.2.2', '0.2.3', '0.2.4')
    try {
        Publish-Release $m.Source '0.2.6'
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.3.0', @{ tag_name = 'pc-v0.2.9'; draft = $true; prerelease = $false },
            @{ tag_name = 'pc-v0.2.8'; draft = $false; prerelease = $true }, '0.2.7', 'core-v0.2.8', '0.2.6', '0.2.5')
        $p = New-FakePlatform $m @() @{ '0.2.2' = 4242 }
        # 0.2.3: a tray started through "current" (its process path does not name the release);
        # its running exe cannot be opened for writing.
        $inUse = [IO.File]::Open((Join-Path $m.Releases '0.2.3\ShadowTray.exe'), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
        try { $r = Invoke-Updater $m 'Now' $p }
        finally { $inUse.Dispose() }
        Assert ($r.Code -eq 0) "exit $($r.Code): $($r.Out)"
        Assert ((Get-CurrentName $m) -eq '0.2.7') "current $(Get-CurrentName $m)"
        $rel = Join-Path $m.Releases '0.2.7'
        foreach ($f in @('ShadowAgent.exe', 'ShadowTray.exe', 'Shadow.Pipe.dll', 'scripts\update-pc.ps1', 'scripts\pc-release-common.ps1', 'scripts\agent-common.ps1')) {
            Assert (Test-Path -LiteralPath (Join-Path $rel $f) -PathType Leaf) "missing $f"
        }
        Assert (-not (Test-Path -LiteralPath (Join-Path $rel 'VERSION'))) 'package root copied'
        $left = @(Get-ChildItem -LiteralPath $m.Releases -Directory -Force | ForEach-Object { $_.Name } | Sort-Object)
        # 0.2.7 current, 0.2.5 previous, 0.2.4 the newest other; 0.2.2 has a tray running in it.
        Assert (($left -join ',') -eq '0.2.2,0.2.3,0.2.4,0.2.5,0.2.7') "left $($left -join ',')"
        Assert ($r.Out -match 'keeping releases\\0\.2\.2: in use \(4242\)') $r.Out
        Assert ($r.Out -match 'keeping releases\\0\.2\.3: in use \(ShadowTray.exe in use\)') $r.Out
        Assert ($global:PcTestSvc.Events.Count -eq 1 -and $global:PcTestSvc.Events[0] -like 'Information 1100 *0.2.5 to 0.2.7*') ($global:PcTestSvc.Events -join '|')
        Assert (@($global:PcTestSvc.Acl | Where-Object { $_ -like "$($m.Install)|*S-1-5-32-545:ReadAndExecute*" }).Count -eq 1) "installation root ACL not set: $($global:PcTestSvc.Acl -join "; ")"
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'download'))) 'download left'
        Assert (Test-Path -LiteralPath (Join-Path $m.Data 'logs\updater.log')) 'no log file'

        # The next run: up to date.
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'up to date') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'update: the new release runs its own updater (self-update through the junction)' {
    $m = New-Machine '0.2.5'
    try {
        Publish-Release $m.Source '0.2.6'
        Write-ReleaseList $m.Source @('0.2.6')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0) $r.Out
        Assert (Test-Path -LiteralPath (Join-Path $m.Current 'scripts\update-pc.ps1')) 'current has no updater'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'signature by another key: nothing installed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7' -SignWith $otherKey
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'signature of SHA256SUMS does not verify') $r.Out
        Assert-Untouched $m $r
        Assert ($global:PcTestSvc.Events[0] -like 'Error 1102 *') ($global:PcTestSvc.Events -join '|')
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'installed key is not the release key: nothing installed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        Copy-Item -LiteralPath $otherPub -Destination (Join-Path $m.State 'pc-release.pub') -Force
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'does not verify') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'no key, or a key file with two blocks: nothing installed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $installedKey = Join-Path $m.State 'pc-release.pub'
        Remove-Item -LiteralPath $installedKey
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'pc-release.pub is missing') $r.Out
        Assert-Untouched $m $r
        [IO.File]::WriteAllText($installedKey, [IO.File]::ReadAllText($pub) + [IO.File]::ReadAllText($otherPub))
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'exactly one PEM block') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'package changed after signing (checksum): nothing installed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7' -CorruptZip
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'SHA-256 of shadow-pc-0.2.7.zip does not match') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'package VERSION or content wrong (signed all the same): nothing installed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7' -Mutate { param($root) [IO.File]::WriteAllText((Join-Path $root 'VERSION'), "0.2.8`n") }
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match "VERSION is '0.2.8'") $r.Out
        Assert-Untouched $m $r
        Remove-Item -LiteralPath (Join-Path $m.Source 'pc-v0.2.7') -Recurse -Force
        Publish-Release $m.Source '0.2.7' -Mutate { param($root) [IO.File]::WriteAllText((Join-Path $root 'tray\Shadow.Pipe.dll'), 'other') }
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'Shadow.Pipe.dll differs') $r.Out
        Assert-Untouched $m $r
        Assert (-not @(Get-ChildItem -LiteralPath $m.Releases -Force -Filter '.staging-*').Count) 'staging left'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'zip entry outside the package folder is refused' {
    $d = New-TempDir
    try {
        $zip = Join-Path $d 'evil.zip'
        $z = [IO.Compression.ZipFile]::Open($zip, [IO.Compression.ZipArchiveMode]::Create)
        try {
            foreach ($n in @('shadow-pc-0.2.7/VERSION', 'shadow-pc-0.2.7/../../evil.txt')) {
                $e = $z.CreateEntry($n); $w = New-Object IO.StreamWriter($e.Open()); $w.Write('x'); $w.Dispose()
            }
        }
        finally { $z.Dispose() }
        $threw = $null
        try { [void](Expand-PcPackage $zip '0.2.7' (Join-Path $d 'out')) } catch { $threw = $_.Exception.Message }
        Assert ($threw -match 'leaves the package folder') "not refused: $threw"
        Assert (-not (Test-Path -LiteralPath (Join-Path $d 'evil.txt'))) 'written outside'
    }
    finally { Remove-TestDir $d }
}

Test 'health check times out: rolled back, version in failed, event, previous release running' {
    $m = New-Machine '0.2.5' @('0.2.3', '0.2.4')
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m @('0.2.7')
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1) "exit $($r.Code): $($r.Out)"
        Assert ((Get-CurrentName $m) -eq '0.2.5') "current $(Get-CurrentName $m)"
        Assert (([IO.File]::ReadAllText((Join-Path $m.State 'failed'))).Trim() -eq '0.2.7') 'not in failed'
        Assert ($global:PcTestSvc.Status -eq 'Running' -and $global:PcTestSvc.Starts -eq 2) "service $($global:PcTestSvc.Status), starts $($global:PcTestSvc.Starts)"
        Assert ([IO.File]::ReadAllText($m.Health) -match '"0.2.5"') 'previous release not healthy'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Warning 1101 *0.2.7*' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        # The failed release does not take the place of a good one.
        $left = @(Get-ChildItem -LiteralPath $m.Releases -Directory -Force | ForEach-Object { $_.Name } | Sort-Object)
        Assert (($left -join ',') -eq '0.2.3,0.2.4,0.2.5') "left $($left -join ',')"
        # Never tried again.
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'skipped: 0.2.7 failed before' -and $r.Out -match 'up to date') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'a version in the failed list is skipped for an older one' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.6'
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7', '0.2.6')
        [IO.File]::WriteAllText((Join-Path $m.State 'failed'), "0.2.7`r`n")
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.6') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'another X.Y is never taken' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.3.0'
        Write-ReleaseList $m.Source @('0.3.0', '1.0.0', '0.2.5', '0.2.4')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'up to date') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'a local build X.Y is replaced by the newest CI release of its series' {
    $m = New-Machine '0.2'
    try {
        Publish-Release $m.Source '0.2.3'
        Write-ReleaseList $m.Source @('0.3.1', '0.2.3')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.3') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'pending from a run killed after the switch: rolled back and recorded as failed' {
    $m = New-Machine '0.2.5' @()
    try {
        $rel = Join-Path $m.Releases '0.2.7'
        New-Item -ItemType Directory -Path $rel | Out-Null
        [IO.File]::WriteAllText((Join-Path $rel 'ShadowAgent.exe'), 'x')
        [IO.Directory]::Delete($m.Current, $false)
        New-Item -ItemType Junction -Path $m.Current -Target $rel | Out-Null
        [IO.File]::WriteAllText((Join-Path $m.State 'pending'), "prev_dir=0.2.5`r`nnew_version=0.2.7`r`nstage=installing`r`n")
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m @('0.2.7')
        $global:PcTestSvc.Status = 'Stopped'
        # -Check only reports it.
        $r = Invoke-Updater $m 'Check' $p
        Assert ($r.Out -match 'earlier run was interrupted' -and (Get-CurrentName $m) -eq '0.2.7') $r.Out
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and (Get-CurrentName $m) -eq '0.2.5') $r.Out
        Assert (([IO.File]::ReadAllText((Join-Path $m.State 'failed'))).Trim() -eq '0.2.7') 'not in failed'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        Assert ($global:PcTestSvc.Status -eq 'Running') 'service not started'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'pending from a run killed before or during the switch: back on the previous release, not failed' {
    $m = New-Machine '0.2.5'
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        # Killed between removing the junction and creating it again.
        [IO.Directory]::Delete($m.Current, $false)
        [IO.File]::WriteAllText((Join-Path $m.State 'pending'), "prev_dir=0.2.5`r`nnew_version=0.2.7`r`nstage=installing`r`n")
        $p = New-FakePlatform $m
        $global:PcTestSvc.Status = 'Stopped'
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Out -match 'interrupted before switching') $r.Out
        # The service came back on 0.2.5 (healthy), so the same run goes on and installs 0.2.7.
        Assert ($r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.7') $r.Out
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'failed'))) 'recorded as failed'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'a staging leftover is removed by the next run' {
    $m = New-Machine
    try {
        $left = Join-Path $m.Releases '.staging-0123456789ab'
        New-Item -ItemType Directory -Path $left | Out-Null
        Write-ReleaseList $m.Source @('0.2.5')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and -not (Test-Path -LiteralPath $left)) $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'lock: a second run while one runs does nothing' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $held = [IO.File]::Open((Join-Path $m.State 'lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        try { $r = Invoke-Updater $m 'Now' $p }
        finally { $held.Dispose() }
        Assert ($r.Code -eq 0 -and $r.Out -match 'another update run is in progress') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'lock: the waiting run leaves the running run''s download folder alone' {
    $m = New-Machine
    try {
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $dl = Join-Path $m.State 'download'
        New-Item -ItemType Directory -Path $dl | Out-Null
        [IO.File]::WriteAllText((Join-Path $dl 'SHA256SUMS'), 'x')
        $held = [IO.File]::Open((Join-Path $m.State 'lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        try { $r = Invoke-Updater $m 'Now' $p }
        finally { $held.Dispose() }
        Assert ($r.Code -eq 0 -and (Test-Path -LiteralPath (Join-Path $dl 'SHA256SUMS'))) "download removed: $($r.Out)"
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'health.json cannot be emptied after the stop: nothing switched, service started again' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $global:PcTestHold = $null
        $p.StopService = {
            $global:PcTestSvc.Stops++; $global:PcTestSvc.Status = 'Stopped'
            $global:PcTestHold = [IO.File]::Open($global:PcTestSvc.Machine.Health, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        }
        # The holder lets go before the service starts (the fake service writes health.json).
        $global:PcTestStart = $p.StartService
        $p.StartService = { if ($global:PcTestHold) { $global:PcTestHold.Dispose(); $global:PcTestHold = $null }; & $global:PcTestStart }
        try { $r = Invoke-Updater $m 'Now' $p }
        finally { if ($global:PcTestHold) { $global:PcTestHold.Dispose() } }
        Assert ($r.Code -eq 1 -and $r.Out -match 'emptying health.json failed') $r.Out
        Assert ((Get-CurrentName $m) -eq '0.2.5' -and $global:PcTestSvc.Status -eq 'Running') "current $(Get-CurrentName $m), service $($global:PcTestSvc.Status)"
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'failed'))) 'recorded as failed'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'health.json cannot be emptied and the service does not start again: pending stays, error event, the next run starts it' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $global:PcTestHold = $null
        $p.StopService = {
            $global:PcTestSvc.Stops++; $global:PcTestSvc.Status = 'Stopped'
            $global:PcTestHold = [IO.File]::Open($global:PcTestSvc.Machine.Health, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
        }
        $start = $p.StartService
        $p.StartService = { $global:PcTestSvc.Starts++; throw 'start refused (test)' }
        try { $r = Invoke-Updater $m 'Now' $p }
        finally { if ($global:PcTestHold) { $global:PcTestHold.Dispose() } }
        Assert ($r.Code -eq 1 -and $r.Out -match 'emptying health.json failed' -and $r.Out -match 'could not be started') $r.Out
        Assert ((Get-CurrentName $m) -eq '0.2.5' -and $global:PcTestSvc.Status -eq 'Stopped') "current $(Get-CurrentName $m), service $($global:PcTestSvc.Status)"
        Assert (Test-Path -LiteralPath (Join-Path $m.State 'pending')) 'pending removed although the service is stopped'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Error 1102 *0.2.7*' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'failed'))) 'recorded as failed'

        # The next run (the service starts again): it starts the service for releases\0.2.5 first.
        $p.StopService = { $global:PcTestSvc.Stops++; $global:PcTestSvc.Status = 'Stopped' }
        $p.StartService = $start
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Out -match 'interrupted before switching' -and $r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.7') $r.Out
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'stopping the service fails: pending removed only when the service runs again' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        # Still running after the failed stop: nothing to start, pending removed.
        $p = New-FakePlatform $m
        $p.StopService = { $global:PcTestSvc.Stops++; throw 'stop refused (test)' }
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'stopping the service failed') $r.Out
        Assert ($global:PcTestSvc.Status -eq 'Running' -and $global:PcTestSvc.Starts -eq 0) "service $($global:PcTestSvc.Status), starts $($global:PcTestSvc.Starts)"
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        # Stopped by the failed stop, and it does not start: pending stays, error event.
        $p = New-FakePlatform $m
        $p.StopService = { $global:PcTestSvc.Stops++; $global:PcTestSvc.Status = 'Stopped'; throw 'stop timed out (test)' }
        $p.StartService = { $global:PcTestSvc.Starts++; throw 'start refused (test)' }
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'could not be started') $r.Out
        Assert ((Get-CurrentName $m) -eq '0.2.5' -and $global:PcTestSvc.Starts -eq 1) "current $(Get-CurrentName $m), starts $($global:PcTestSvc.Starts)"
        Assert (Test-Path -LiteralPath (Join-Path $m.State 'pending')) 'pending removed although the service is stopped'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Error 1102 *' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
    }
    finally { Remove-TestDir $m.Dir }
}

# Runs powershell.exe as the task would; @(exit code, all output).
function Invoke-Launcher([string] $Exe, [string] $Arguments) {
    $psi = New-Object Diagnostics.ProcessStartInfo($Exe, $Arguments)
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $proc = [Diagnostics.Process]::Start($psi)
    $err = $proc.StandardError.ReadToEndAsync()
    $text = $proc.StandardOutput.ReadToEnd() + $err.Result
    $proc.WaitForExit()
    $global:LASTEXITCODE = $proc.ExitCode
    return $text
}

Test 'task launcher: current''s updater, else the newest release''s (no "current" after a killed switch)' {
    $m = New-Machine '0.2.5'
    try {
        foreach ($v in @('0.2.5', '0.2.7')) {
            $sd = Join-Path $m.Releases "$v\scripts"
            New-Item -ItemType Directory -Path $sd -Force | Out-Null
            foreach ($s in @('agent-common.ps1', 'pc-release-common.ps1', 'update-pc.ps1')) { Copy-Item -LiteralPath (Join-Path $PSScriptRoot $s) -Destination $sd }
        }
        # A marker in 0.2.7's copy shows which updater ran.
        Add-Content -LiteralPath (Join-Path $m.Releases '0.2.7\scripts\update-pc.ps1') -Value '# launcher-test'
        [IO.File]::WriteAllText((Join-Path $m.Releases '0.2.7\scripts\agent-common.ps1'), ([IO.File]::ReadAllText((Join-Path $PSScriptRoot 'agent-common.ps1')) + "`nWrite-Host 'from-0.2.7'`n"))
        $extra = "-Check -InstallRoot '$($m.Install)' -DataRoot '$($m.Data)' -Source '$($m.Source)'"
        $launch = Get-PcUpdaterTaskArguments $m.Install $extra
        Assert ($launch.StartsWith('-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ')) $launch
        $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $out = Invoke-Launcher $ps $launch
        # Not elevated: the updater itself answers (exit 2), so it was found and run.
        Assert ($LASTEXITCODE -eq 2 -and $out -match 'elevated' -and $out -notmatch 'from-0.2.7') "with current: $LASTEXITCODE $out"
        [IO.Directory]::Delete($m.Current, $false)
        $out = Invoke-Launcher $ps $launch
        Assert ($LASTEXITCODE -eq 2 -and $out -match 'from-0.2.7') "without current: $LASTEXITCODE $out"
        Remove-Item -LiteralPath (Join-Path $m.Releases '0.2.5\scripts'), (Join-Path $m.Releases '0.2.7\scripts') -Recurse -Force
        $out = Invoke-Launcher $ps $launch
        Assert ($LASTEXITCODE -eq 3) "no updater: $LASTEXITCODE $out"
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'offline (no release list) or an asset not uploaded yet: quiet exit 0, nothing changed' {
    $m = New-Machine
    try {
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'could not be fetched') $r.Out
        Assert-Untouched $m $r
        Publish-Release $m.Source '0.2.7'
        Remove-Item -LiteralPath (Join-Path $m.Source 'pc-v0.2.7\shadow-pc-0.2.7.zip')
        Write-ReleaseList $m.Source @('0.2.7')
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'not available yet') $r.Out
        Assert-Untouched $m $r
        Assert ($global:PcTestSvc.Events.Count -eq 0) 'event written'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'service not running, or not reporting the installed version: not updated' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $global:PcTestSvc.Status = 'Stopped'
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'is not running') $r.Out
        Assert-Untouched $m $r
        $global:PcTestSvc.Status = 'Running'
        Write-Health $m '0.2.4'
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'has not reported 0.2.5') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test '-Check and -DryRun change nothing; -DryRun verifies' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Check' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'update available: 0.2.5 -> 0.2.7') $r.Out
        Assert-Untouched $m $r
        $r = Invoke-Updater $m 'DryRun' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'signature and checksum verified' -and $r.Out -match 'dry run') $r.Out
        Assert-Untouched $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test '-Disable stops -Scheduled, not -Now; -Enable turns it back on' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        $r = Invoke-Updater $m 'Disable' $p
        Assert ($r.Code -eq 0 -and (Test-Path -LiteralPath (Join-Path $m.State 'disabled'))) $r.Out
        $r = Invoke-Updater $m 'Scheduled' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'automatic updates are off') $r.Out
        Assert-Untouched $m $r
        $r = Invoke-Updater $m 'Enable' $p
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'disabled'))) $r.Out
        $r = Invoke-Updater $m 'Scheduled' $p
        Assert ($r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.7') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'wrong use: no mode, two modes, test options without SHADOW_UPDATE_TEST, not elevated' {
    $m = New-Machine
    try {
        $global:LASTEXITCODE = 0
        $out = & $updater *>&1 | Out-String -Width 4096
        Assert ($LASTEXITCODE -eq 2) "no mode: $out"
        $out = & $updater -Now -Check *>&1 | Out-String -Width 4096
        Assert ($LASTEXITCODE -eq 2) "two modes: $out"
        $env:SHADOW_UPDATE_TEST = $null
        try { $out = & $updater -Check -InstallRoot $m.Install *>&1 | Out-String -Width 4096 }
        finally { $env:SHADOW_UPDATE_TEST = '1' }
        Assert ($LASTEXITCODE -eq 2 -and $out -match 'deploy tests only') "test option: $out"
        $p = New-FakePlatform $m
        $p.IsElevated = { $false }
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 2 -and $r.Out -match 'elevated') $r.Out
    }
    finally { Remove-TestDir $m.Dir }
}

Remove-TestDir $work
if ($script:failed) { Write-Output "$script:failed test(s) failed"; exit 1 }
Write-Output 'all passed'
