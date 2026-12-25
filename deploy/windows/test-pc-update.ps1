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
    $global:PcTestSvc = @{ Status = 'Running'; Fail = $FailVersions; Events = New-Object Collections.Generic.List[string]; Stops = 0; Starts = 0; Machine = $M; Trays = $TrayFolders; Acl = New-Object Collections.Generic.List[string]; Sleeps = New-Object Collections.Generic.List[int] }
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
        Sleep           = { param([int] $Seconds) $global:PcTestSvc.Sleeps.Add($Seconds) }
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
        # The speech services (install-speech.ps1) are beside releases\, not part of a release.
        $speech = Join-Path $m.Install 'speech\speech-host.json'
        New-Item -ItemType Directory -Path (Split-Path $speech) | Out-Null
        [IO.File]::WriteAllText($speech, '{"enabled":true}')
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
        Assert ([IO.File]::ReadAllText($speech) -eq '{"enabled":true}') 'the speech folder was changed'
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
        # The service started and failed the health check: no further start attempt, no wait.
        Assert ($global:PcTestSvc.Sleeps.Count -eq 0 -and $r.Out -notmatch 'retrying') "waited $($global:PcTestSvc.Sleeps -join ','): $($r.Out)"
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

# The fake start of the new release (current = 0.2.7) is refused $Times times, as Windows does
# while the antivirus still scans a new executable; the previous release always starts.
function Set-RefusedStarts($P, [int] $Times) {
    $global:PcTestRefuse = $Times
    $global:PcTestStart = $P.StartService
    $P.StartService = {
        if ((Get-CurrentName $global:PcTestSvc.Machine) -eq '0.2.7' -and $global:PcTestRefuse -gt 0) {
            $global:PcTestRefuse--; $global:PcTestSvc.Starts++
            throw 'Access is denied (test)'
        }
        & $global:PcTestStart
    }
}

Test 'service start refused right after the switch: tried again with growing waits, the last attempt starts it' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        Set-RefusedStarts $p 5
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and $r.Out -match 'updated: the service runs 0\.2\.7') "exit $($r.Code): $($r.Out)"
        Assert ((Get-CurrentName $m) -eq '0.2.7' -and $global:PcTestSvc.Starts -eq 6) "current $(Get-CurrentName $m), starts $($global:PcTestSvc.Starts)"
        Assert (($global:PcTestSvc.Sleeps -join ',') -eq '5,10,20,40,60') "waits $($global:PcTestSvc.Sleeps -join ',')"
        for ($i = 1; $i -le 5; $i++) {
            Assert ($r.Out -match "starting the service failed \(attempt $i/6\), retrying in $($global:PcTestSvc.Sleeps[$i - 1]) s: Access is denied") "attempt $i not logged: $($r.Out)"
        }
        Assert ((Get-Content -LiteralPath (Join-Path $m.Data 'logs\updater.log') -Raw) -match 'attempt 5/6\), retrying in 60 s') 'attempts not in updater.log'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'failed'))) 'recorded as failed'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Information 1100 *' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'service start refused on every attempt: rolled back after the last, version in failed' {
    $m = New-Machine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-FakePlatform $m
        Set-RefusedStarts $p 6
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'starting the service failed \(attempt 6/6\): Access is denied' -and $r.Out -match 'rolled back') "exit $($r.Code): $($r.Out)"
        Assert (($global:PcTestSvc.Sleeps -join ',') -eq '5,10,20,40,60') "waits $($global:PcTestSvc.Sleeps -join ',')"
        # 6 refused starts of 0.2.7, then one start (not retried) of 0.2.5.
        Assert ((Get-CurrentName $m) -eq '0.2.5' -and $global:PcTestSvc.Starts -eq 7 -and $global:PcTestSvc.Status -eq 'Running') "current $(Get-CurrentName $m), starts $($global:PcTestSvc.Starts), service $($global:PcTestSvc.Status)"
        Assert (([IO.File]::ReadAllText((Join-Path $m.State 'failed'))).Trim() -eq '0.2.7') 'not in failed'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Warning 1101 *0.2.7*' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) 'pending left'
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

Test 'pending from a run killed before the switch, previous release does not come up: pending stays, error event, not failed' {
    $m = New-Machine '0.2.5'
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        [IO.File]::WriteAllText((Join-Path $m.State 'pending'), "prev_dir=0.2.5`r`nnew_version=0.2.7`r`nstage=installing`r`n")
        # A stale health.json from before the interruption says 0.2.5 started; the updater must
        # clear it first, or Wait-Healthy passes on it. 0.2.5 never writes a new one.
        Write-Health $m '0.2.5'
        $p = New-FakePlatform $m @('0.2.5')
        $global:PcTestSvc.Status = 'Stopped'
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 1 -and $r.Out -match 'does not report releases\\0\.2\.5') $r.Out
        Assert ((Get-CurrentName $m) -eq '0.2.5' -and -not (Test-Path -LiteralPath (Join-Path $m.Releases '0.2.7'))) "current $(Get-CurrentName $m): $($r.Out)"
        Assert (Test-Path -LiteralPath (Join-Path $m.State 'pending')) 'pending removed although the service does not come up'
        Assert (@($global:PcTestSvc.Events | Where-Object { $_ -like 'Error 1102 *0.2.7*interrupted*0.2.5*' }).Count -eq 1) ($global:PcTestSvc.Events -join '|')
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'failed'))) 'recorded as failed'

        # The next run, the service comes up again: pending finished and the update goes on.
        $global:PcTestSvc.Fail = @()
        $global:PcTestSvc.Status = 'Stopped'
        $r = Invoke-Updater $m 'Now' $p
        Assert ($r.Code -eq 0 -and (Get-CurrentName $m) -eq '0.2.7' -and -not (Test-Path -LiteralPath (Join-Path $m.State 'pending'))) $r.Out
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

Test 'task launcher: current''s updater, else the newest release''s (no "current" after a killed switch), -Scheduled, no encoded command' {
    $m = New-Machine '0.2.5'
    try {
        # Stub updaters that name themselves: the real one would run against the real roots
        # with -Scheduled. That update-pc.ps1 takes -Scheduled is checked on the real file.
        Assert ((Get-Command (Join-Path $PSScriptRoot 'update-pc.ps1')).Parameters.ContainsKey('Scheduled')) 'update-pc.ps1 has no -Scheduled'
        foreach ($v in @('0.2.5', '0.2.7', '0.2.10')) {
            $sd = Join-Path $m.Releases "$v\scripts"
            New-Item -ItemType Directory -Path $sd -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $sd 'update-pc.ps1'), "Write-Output `"ran-$v `$args`"`nexit 7`n")
        }
        # A link named like a newer release is never followed.
        New-Item -ItemType Junction -Path (Join-Path $m.Releases '0.2.99') -Target (Join-Path $m.Releases '0.2.7') | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'update-launcher.ps1') -Destination $m.Install
        $launch = Get-PcUpdaterTaskArguments $m.Install
        Assert ($launch -ceq "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $m.Install 'update-launcher.ps1')`"") $launch
        Assert ($launch -notmatch 'Encoded') $launch
        $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $out = Invoke-Launcher $ps $launch
        Assert ($LASTEXITCODE -eq 7 -and $out -match 'ran-0\.2\.5 -Scheduled') "with current: $LASTEXITCODE $out"
        [IO.Directory]::Delete($m.Current, $false)
        $out = Invoke-Launcher $ps $launch
        Assert ($LASTEXITCODE -eq 7 -and $out -match 'ran-0\.2\.10 -Scheduled') "without current: $LASTEXITCODE $out"
        [IO.Directory]::Delete((Join-Path $m.Releases '0.2.99'), $false)
        foreach ($v in @('0.2.5', '0.2.7', '0.2.10')) { Remove-Item -LiteralPath (Join-Path $m.Releases "$v\scripts") -Recurse -Force }
        $out = Invoke-Launcher $ps $launch
        Assert ($LASTEXITCODE -eq 3 -and $out -match 'no updater found') "no updater: $LASTEXITCODE $out"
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
        Assert ($r.Code -eq 2 -and $r.Out -match 'elevated' -and $r.Out -notmatch 'log file not written') $r.Out
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.Data 'logs\updater.log'))) 'not elevated: written to the log'
    }
    finally { Remove-TestDir $m.Dir }
}

# ------------------------------------------------------------------ first install (install-pc.ps1)

$installPc = Join-Path $PSScriptRoot 'install-pc.ps1'
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')

# A machine with nothing installed: install and data roots do not exist yet.
function New-EmptyMachine {
    $t = New-TempDir
    $m = @{ Dir = $t; Install = Join-Path $t 'pf'; Data = Join-Path $t 'pd'; Source = Join-Path $t 'src' }
    $m.Releases = Join-Path $m.Install 'releases'
    $m.Current = Join-Path $m.Install 'current'
    $m.State = Join-Path $m.Data 'updater'
    New-Item -ItemType Directory -Path $m.Source | Out-Null
    return $m
}

# Fake install scripts and task registration; $global:PcInstall records the calls in order.
# The fake install-agent.ps1 does what the real one does to the install root: releases\<v>\
# from the package's service\ and tray\, and "current" on it.
function New-InstallPlatform($M) {
    $global:PcInstall = @{ Calls = New-Object Collections.Generic.List[string]; Agent = $null; AgentSaw = $null; Core = $null; CoreCheck = $null; CoreFails = $false; Task = $null; TaskName = $null; Acl = New-Object Collections.Generic.List[string]; AclFor = @{}; Machine = $M }
    return @{
        IsElevated      = { $true }
        # The ACL a folder has: $global:PcInstall.AclFor[<path>] when set, else what install-pc.ps1
        # and install-agent.ps1 write (the temp folders' real owner is the test's account).
        ReadAcl         = {
            param([string] $Path)
            if ($global:PcInstall.AclFor.ContainsKey($Path)) { return $global:PcInstall.AclFor[$Path] }
            if ($Path -eq $global:PcInstall.Machine.Data) { return New-ExactAcl -Grants (Get-DataRootGrants (Get-ServiceSid 'ShadowAgent')) -Directory }
            return New-ExactAcl -Grants @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl)) -Directory
        }
        SetFolderAcl    = { param($Path, $Grants) $global:PcInstall.Acl.Add("$Path|$(Format-AclGrants $Grants)") }
        SetFileAcl      = { param($Path, $Grants) $global:PcInstall.Acl.Add("$Path|$(Format-AclGrants $Grants)") }
        InstallAgent    = {
            param([string] $Script, [hashtable] $Arguments)
            $global:PcInstall.Calls.Add('agent')
            $global:PcInstall.Agent = $Arguments
            $global:PcInstall.AgentSaw = @{
                Script = (Test-Path -LiteralPath $Script -PathType Leaf)
                Service = (Test-Path -LiteralPath (Join-Path $Arguments.PublishDir 'ShadowAgent.exe') -PathType Leaf)
                Tray = (Test-Path -LiteralPath (Join-Path $Arguments.TrayPublishDir 'ShadowTray.exe') -PathType Leaf)
            }
            if ($Arguments.WhatIf) { return }
            $v = (Split-Path -Leaf (Split-Path -Parent $Arguments.PublishDir)).Substring('shadow-pc-'.Length)
            $m = $global:PcInstall.Machine
            $rel = Join-Path $m.Releases $v
            New-Item -ItemType Directory -Path $rel -Force | Out-Null
            Copy-Item -Path (Join-Path $Arguments.PublishDir '*') -Destination $rel -Force
            Copy-Item -Path (Join-Path $Arguments.TrayPublishDir '*') -Destination $rel -Force
            if (Test-Path -LiteralPath $m.Current) { [IO.Directory]::Delete($m.Current, $false) }
            New-Item -ItemType Junction -Path $m.Current -Target $rel | Out-Null
        }
        InstallCoreTask = {
            param([string] $Script, [hashtable] $Arguments)
            if ($global:PcInstall.CoreFails) { throw 'node.exe not found (test)' }
            if ($Arguments.WhatIf) { $global:PcInstall.Calls.Add('core-check'); $global:PcInstall.CoreCheck = $Arguments }
            else { $global:PcInstall.Calls.Add('core'); $global:PcInstall.Core = $Arguments }
        }
        NewPrivateDir   = { param([string] $Path) $global:PcInstall.Calls.Add('private-dir'); New-Item -ItemType Directory -Path $Path -WhatIf:$false | Out-Null }
        # A plain folder (the real one sets owner Administrators, which needs elevation).
        NewDataRoot     = { param([string] $Path) if (-not (Test-Path -LiteralPath $Path)) { New-Item -ItemType Directory -Path $Path | Out-Null } }
        RegisterTask    = { param([string] $Name, [string] $Path, $Task) $global:PcInstall.Calls.Add('task'); $global:PcInstall.TaskName = "$Path$Name"; $global:PcInstall.Task = $Task }
    }
}

function Invoke-InstallPc($M, [hashtable] $Platform, [hashtable] $Extra = @{}) {
    $splat = @{ InstallRoot = $M.Install; DataRoot = $M.Data; Source = $M.Source; PublicKey = $pub; Platform = $Platform; PiAddress = '192.0.2.10'; PiPort = 8700 }
    foreach ($k in $Extra.Keys) { $splat[$k] = $Extra[$k] }
    $err = $null
    $global:LASTEXITCODE = 0
    try { $out = & $installPc @splat *>&1 | Out-String -Width 4096 }
    catch { $err = $_.Exception.Message; $out = '' }
    return @{ Out = $out; Error = $err; Code = $LASTEXITCODE }
}

# A folder ACL like New-ExactAcl's, then changed by $Change (owner, extra entries).
function New-TestDirAcl([object[]] $Grants, [scriptblock] $Change) {
    $acl = New-ExactAcl -Grants $Grants -Directory
    if ($Change) { & $Change $acl }
    return $acl
}

function Add-TestAllow($Acl, [string] $Sid, [Security.AccessControl.FileSystemRights] $Rights, [string] $Inherit = 'ContainerInherit, ObjectInherit', [string] $Propagate = 'None') {
    $Acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($Sid), $Rights, $Inherit, $Propagate, 'Allow'))
}

function Assert-NothingInstalled($M, $Result) {
    Assert ($null -ne $Result.Error) "no error: $($Result.Out)"
    $calls = @($global:PcInstall.Calls | Where-Object { $_ -ne 'private-dir' })
    Assert ($calls.Count -eq 0) "called: $($global:PcInstall.Calls -join ',')"
    Assert (-not (Test-Path -LiteralPath $M.Install)) 'install root created'
    Assert (-not (Test-Path -LiteralPath (Join-Path $M.State 'pc-release.pub'))) 'key installed'
    Assert (-not ((Test-Path -LiteralPath $M.State) -and @(Get-ChildItem -LiteralPath $M.State -Filter 'install*').Count)) 'work folder left'
}

Test 'install-pc: newest pc-v<X.Y>.<n>, verified, install-agent with absolute package paths, scripts, key, updater task, tray task' {
    $m = New-EmptyMachine
    try {
        foreach ($v in @('0.2.5', '0.2.7', '0.3.1')) { Publish-Release $m.Source $v }
        Write-ReleaseList $m.Source @('0.3.1', '0.2.7', '0.2.5')
        $p = New-InstallPlatform $m
        $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
        Assert ($null -eq $r.Error) "error: $($r.Error)"
        Assert (($global:PcInstall.Calls -join ',') -eq 'private-dir,core-check,agent,task,core') "calls $($global:PcInstall.Calls -join ',')"
        $a = $global:PcInstall.Agent
        Assert ([IO.Path]::IsPathRooted($a.PublishDir) -and $a.PublishDir -like '*\shadow-pc-0.2.7\service') "PublishDir $($a.PublishDir)"
        Assert ([IO.Path]::IsPathRooted($a.TrayPublishDir) -and $a.TrayPublishDir -like '*\shadow-pc-0.2.7\tray') "TrayPublishDir $($a.TrayPublishDir)"
        Assert ($global:PcInstall.AgentSaw.Script -and $global:PcInstall.AgentSaw.Service -and $global:PcInstall.AgentSaw.Tray) 'package not there at install time'
        Assert ($a.PiAddress -eq '192.0.2.10' -and $a.PiPort -eq 8700 -and $a.InstallRoot -eq $m.Install -and $a.WhatIf -eq $false) 'install-agent options'
        $c = $global:PcInstall.Core
        $cc = $global:PcInstall.CoreCheck
        Assert ($cc.TrayPath -like '*\shadow-pc-0.2.7\tray\ShadowTray.exe' -and $cc.RepoRoot -eq $repoRoot -and $cc.NoShortcut) "core task check $($cc.TrayPath)"
        Assert ($c.RepoRoot -eq $repoRoot -and $c.TrayPath -eq (Join-Path $m.Install 'current\ShadowTray.exe') -and $c.Force -and $c.WhatIf -eq $false) "core task options $($c.RepoRoot) $($c.TrayPath)"
        Assert (Test-Path -LiteralPath (Join-Path $m.Releases '0.2.7\scripts\update-pc.ps1') -PathType Leaf) 'scripts not in the release'
        Assert (Test-Path -LiteralPath (Join-Path $m.Current 'scripts\pc-release-common.ps1') -PathType Leaf) 'scripts not reachable through current'
        $installed = Join-Path $m.State 'pc-release.pub'
        Assert ([IO.File]::ReadAllText($installed) -eq [IO.File]::ReadAllText($pub)) 'public key not installed'
        $adminOnly = Format-AclGrants @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
        Assert ($global:PcInstall.Acl -contains "$($m.State)|$adminOnly") "updater\ ACL: $($global:PcInstall.Acl -join '; ')"
        Assert ($global:PcInstall.Acl -contains "$installed|$adminOnly") "key ACL: $($global:PcInstall.Acl -join '; ')"
        Assert ($global:PcInstall.Acl -contains "$($m.Data)|$(Format-AclGrants (Get-DataRootGrants (Get-ServiceSid 'ShadowAgent')))") 'data root ACL'
        Assert (-not @(Get-ChildItem -LiteralPath $m.State -Filter 'install*').Count) 'work folder left'
        $t = $global:PcInstall.Task
        Assert ($global:PcInstall.TaskName -eq '\ShadowAssistant\Shadow Assistant PC update') $global:PcInstall.TaskName
        Assert ($t.Actions[0].Execute -like '*\System32\WindowsPowerShell\v1.0\powershell.exe') $t.Actions[0].Execute
        Assert ($t.Actions[0].Arguments -ceq (Get-PcUpdaterTaskArguments $m.Install)) 'task arguments are not Get-PcUpdaterTaskArguments'
        Assert ($t.Actions[0].Arguments -notmatch 'Encoded') $t.Actions[0].Arguments
        $launcher = Join-Path $m.Install 'update-launcher.ps1'
        Assert ((Get-PcFileSha256 $launcher) -eq (Get-PcFileSha256 (Join-Path $PSScriptRoot 'update-launcher.ps1'))) 'launcher not the repository''s'
        Assert ($global:PcInstall.Acl -contains "$launcher|$(Format-AclGrants (Get-PcUpdateLauncherGrants))") "launcher ACL: $($global:PcInstall.Acl -join '; ')"
        Assert ($t.Principal.UserId -eq 'SYSTEM' -and [string]$t.Principal.RunLevel -eq 'Highest') "principal $($t.Principal.UserId) $($t.Principal.RunLevel)"
        $kinds = @($t.Triggers | ForEach-Object { $_.CimClass.CimClassName })
        Assert (($kinds -contains 'MSFT_TaskDailyTrigger') -and $kinds.Count -eq 1) "triggers $($kinds -join ',')"
        Assert ([bool]$t.Settings.StartWhenAvailable) 'start when available'
        Assert ([string]$t.Settings.MultipleInstances -eq 'IgnoreNew') 'multiple instances'

        # The updater installed this way finds no newer release and reaches it through current.
        $global:PcInstall.Calls.Clear()
        $r = Invoke-InstallPc $m $p @{ Version = '0.2.5'; NoCoreTask = $true }
        Assert ($null -eq $r.Error -and $global:PcInstall.Agent.PublishDir -like '*\shadow-pc-0.2.5\service') "exact version: $($r.Error) $($global:PcInstall.Agent.PublishDir)"
        Assert (($global:PcInstall.Calls -join ',') -eq 'private-dir,agent,task') "-NoCoreTask: $($global:PcInstall.Calls -join ',')"
        # Re-running rewrites a changed launcher (e.g. one left by hand) and registers the task again.
        [IO.File]::WriteAllText($launcher, 'changed')
        $global:PcInstall.Calls.Clear()
        $r = Invoke-InstallPc $m $p @{ Version = '0.2.5'; NoCoreTask = $true }
        Assert ($null -eq $r.Error -and ($global:PcInstall.Calls -join ',') -eq 'private-dir,agent,task') "re-run: $($r.Error) $($global:PcInstall.Calls -join ',')"
        Assert ((Get-PcFileSha256 $launcher) -eq (Get-PcFileSha256 (Join-Path $PSScriptRoot 'update-launcher.ps1'))) 'launcher not rewritten'
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'install-pc: refused before anything is installed (other signer, corrupt package, wrong VERSION, missing, other or non-P-256 key)' {
    $cases = @(
        @{ Name = 'other signer'; Publish = { param($s) Publish-Release $s '0.2.7' -SignWith $otherKey }; Key = $pub; Want = 'signature of SHA256SUMS does not verify' }
        @{ Name = 'corrupt package'; Publish = { param($s) Publish-Release $s '0.2.7' -CorruptZip }; Key = $pub; Want = 'SHA-256 of shadow-pc-0.2.7.zip does not match' }
        @{ Name = 'wrong VERSION'; Publish = { param($s) Publish-Release $s '0.2.7' -Mutate { param($root) [IO.File]::WriteAllText((Join-Path $root 'VERSION'), "0.2.8`n") } }; Key = $pub; Want = "VERSION is '0.2.8'" }
        @{ Name = 'missing key'; Publish = { param($s) Publish-Release $s '0.2.7' }; Key = (Join-Path $keyDir 'none.pub'); Want = 'is missing' }
        @{ Name = 'other key'; Publish = { param($s) Publish-Release $s '0.2.7' }; Key = $otherPub; Want = 'does not verify' }
        @{ Name = 'P-384 key'; Publish = { param($s) Publish-Release $s '0.2.7' }; Key = (Join-Path $keyDir 'p384.pub'); Want = 'not usable' }
    )
    foreach ($case in $cases) {
        $m = New-EmptyMachine
        try {
            & $case.Publish $m.Source
            Write-ReleaseList $m.Source @('0.2.7')
            $p = New-InstallPlatform $m
            $r = Invoke-InstallPc $m $p @{ Version = '0.2'; PublicKey = $case.Key }
            Assert ($r.Error -match [regex]::Escape($case.Want)) "$($case.Name): $($r.Error) $($r.Out)"
            Assert-NothingInstalled $m $r
            if ($case.Name -in @('missing key', 'P-384 key')) { Assert (-not (Test-Path -LiteralPath $m.Data)) "$($case.Name): data root created before the key was checked" }
        }
        catch { throw "$($case.Name): $($_.Exception.Message)" }
        finally { Remove-TestDir $m.Dir }
    }
}

Test 'install-pc: refused while an interrupted update left pending; not published: refused' {
    $m = New-EmptyMachine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        New-Item -ItemType Directory -Path $m.State -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path $m.State 'pending'), "prev_dir=0.2.5`r`nnew_version=0.2.7`r`nstage=installing`r`n")
        $p = New-InstallPlatform $m
        $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
        Assert ($r.Error -match 'pending exists') "$($r.Error) $($r.Out)"
        Assert-NothingInstalled $m $r
        Remove-Item -LiteralPath (Join-Path $m.State 'pending')
        $r = Invoke-InstallPc $m $p @{ Version = '0.3' }
        Assert ($r.Error -match 'No published pc-v0\.3') "$($r.Error) $($r.Out)"
        Assert-NothingInstalled $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'install-pc -WhatIf: verified, every step a dry run, nothing written to the install or data root' {
    $m = New-EmptyMachine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-InstallPlatform $m
        $p.IsElevated = { $false }
        $r = Invoke-InstallPc $m $p @{ Version = '0.2'; WhatIf = $true }
        Assert ($null -eq $r.Error) "error: $($r.Error)"
        Assert ($r.Out -match 'Verified\s+: pc-v0\.2\.7' -and $r.Out -match 'Dry run') $r.Out
        Assert (($global:PcInstall.Calls -join ',') -eq 'core-check,agent') "calls $($global:PcInstall.Calls -join ',')"
        Assert ($global:PcInstall.Agent.WhatIf -eq $true -and $global:PcInstall.AgentSaw.Service) 'install-agent not run as a dry run on the package'
        Assert ($r.Out -match 'would run install-core-task\.ps1') $r.Out
        Assert (-not (Test-Path -LiteralPath $m.Install) -and -not (Test-Path -LiteralPath $m.Data)) 'something written'
        Assert ($global:PcInstall.Acl.Count -eq 0) 'ACL written'

        # Elevated: unpacked into a folder made Administrators and SYSTEM only at creation.
        $p.IsElevated = { $true }
        $global:PcInstall.Calls.Clear()
        $r = Invoke-InstallPc $m $p @{ Version = '0.2'; WhatIf = $true }
        Assert ($null -eq $r.Error -and ($global:PcInstall.Calls -join ',') -eq 'private-dir,core-check,agent') "elevated: $($r.Error) $($global:PcInstall.Calls -join ',')"
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'install-pc: a failing tray task check stops before the service is installed' {
    $m = New-EmptyMachine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-InstallPlatform $m
        $global:PcInstall.CoreFails = $true
        $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
        Assert ($r.Error -match 'node.exe not found') "$($r.Error) $($r.Out)"
        Assert-NothingInstalled $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'install-pc: an existing safe data root is used (ACL written); a junction there, or a link in a leftover work folder, is not followed' {
    $m = New-EmptyMachine
    $outside = New-TempDir
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        [IO.File]::WriteAllText((Join-Path $outside 'keep.txt'), 'keep')
        New-Item -ItemType Directory -Path (Join-Path $m.State 'install-old') -Force | Out-Null
        New-Item -ItemType Junction -Path (Join-Path $m.State 'install-old\link') -Target $outside | Out-Null
        $p = New-InstallPlatform $m
        $r = Invoke-InstallPc $m $p @{ Version = '0.2'; NoCoreTask = $true }
        Assert ($null -eq $r.Error) "error: $($r.Error)"
        Assert (Test-Path -LiteralPath (Join-Path $outside 'keep.txt')) 'the junction target was emptied'
        Assert (-not (Test-Path -LiteralPath (Join-Path $m.State 'install-old'))) 'leftover not removed'
        Assert ($global:PcInstall.Acl -contains "$($m.Data)|$(Format-AclGrants (Get-DataRootGrants (Get-ServiceSid 'ShadowAgent')))") 'existing data root ACL not written'

        $m2 = New-EmptyMachine
        try {
            Publish-Release $m2.Source '0.2.7'
            Write-ReleaseList $m2.Source @('0.2.7')
            New-Item -ItemType Junction -Path $m2.Data -Target $outside | Out-Null
            $p = New-InstallPlatform $m2
            $r = Invoke-InstallPc $m2 $p @{ Version = '0.2' }
            Assert ($r.Error -match 'link or junction') "$($r.Error) $($r.Out)"
            Assert ($global:PcInstall.Calls.Count -eq 0 -and $global:PcInstall.Acl.Count -eq 0) 'went on'
        }
        finally { Remove-TestDir $m2.Dir }
    }
    finally { Remove-TestDir $m.Dir; Remove-TestDir $outside }
}

Test 'install-pc: an existing data root or updater\ a non-administrator can change is refused, nothing written or called; a correctly set one is used' {
    $adminOnly = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
    $svcSid = Get-ServiceSid 'ShadowAgent'
    $dataGrants = Get-DataRootGrants $svcSid
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $cases = @(
        @{ Name = 'data root owned by a user'; Dir = 'Data'; Acl = (New-TestDirAcl $dataGrants { param($a) $a.SetOwner([Security.Principal.SecurityIdentifier]::new($me)) }); Want = "owner is $me" }
        @{ Name = 'data root writable by Users'; Dir = 'Data'; Acl = (New-TestDirAcl $dataGrants { param($a) Add-TestAllow $a $UsersSid Modify }); Want = "$UsersSid may change it" }
        @{ Name = 'data root: Authenticated Users may create folders (children only)'; Dir = 'Data'; Acl = (New-TestDirAcl $dataGrants { param($a) Add-TestAllow $a 'S-1-5-11' AppendData 'ContainerInherit' 'InheritOnly' }); Want = 'S-1-5-11 may change it' }
        @{ Name = 'updater\ owned by a user'; Dir = 'State'; Acl = (New-TestDirAcl $adminOnly { param($a) $a.SetOwner([Security.Principal.SecurityIdentifier]::new($me)) }); Want = "owner is $me" }
        @{ Name = 'updater\ ACL changeable by the user'; Dir = 'State'; Acl = (New-TestDirAcl $adminOnly { param($a) Add-TestAllow $a $me ChangePermissions }); Want = "$me may change it" }
        @{ Name = 'updater\ ownable by Everyone'; Dir = 'State'; Acl = (New-TestDirAcl $adminOnly { param($a) Add-TestAllow $a 'S-1-1-0' TakeOwnership }); Want = 'S-1-1-0 may change it' }
    )
    foreach ($case in $cases) {
        $m = New-EmptyMachine
        try {
            Publish-Release $m.Source '0.2.7'
            Write-ReleaseList $m.Source @('0.2.7')
            New-Item -ItemType Directory -Path $m.State -Force | Out-Null
            $p = New-InstallPlatform $m
            $global:PcInstall.AclFor[$m[$case.Dir]] = $case.Acl
            $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
            Assert ($r.Error -match 'not safe to use' -and $r.Error -match [regex]::Escape($case.Want)) "$($case.Name): $($r.Error) $($r.Out)"
            Assert ($global:PcInstall.Calls.Count -eq 0 -and $global:PcInstall.Acl.Count -eq 0) "$($case.Name): went on: $($global:PcInstall.Calls -join ',') / $($global:PcInstall.Acl -join '; ')"
            Assert (-not (Test-Path -LiteralPath $m.Install)) "$($case.Name): install root created"
            Assert (@(Get-ChildItem -LiteralPath $m.State -Force).Count -eq 0) "$($case.Name): written to updater\"
        }
        catch { throw "$($case.Name): $($_.Exception.Message)" }
        finally { Remove-TestDir $m.Dir }
    }

    # As install-agent.ps1 leaves it (the service's grants, even a write one on a child's
    # behalf, are not a reason to refuse) and updater\ Administrators and SYSTEM only: used.
    $m = New-EmptyMachine
    try {
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        New-Item -ItemType Directory -Path (Join-Path $m.Data 'agent') -Force | Out-Null
        New-Item -ItemType Directory -Path $m.State -Force | Out-Null
        $p = New-InstallPlatform $m
        $global:PcInstall.AclFor[$m.Data] = New-TestDirAcl $dataGrants { param($a) Add-TestAllow $a $svcSid Modify 'ContainerInherit' 'InheritOnly' }
        $global:PcInstall.AclFor[$m.State] = New-TestDirAcl $adminOnly
        $r = Invoke-InstallPc $m $p @{ Version = '0.2'; NoCoreTask = $true }
        Assert ($null -eq $r.Error) "safe folders refused: $($r.Error) $($r.Out)"
        Assert (($global:PcInstall.Calls -join ',') -eq 'private-dir,agent,task') "calls $($global:PcInstall.Calls -join ',')"
    }
    finally { Remove-TestDir $m.Dir }
}

Test 'install-pc: a data root missing at the first look but made by someone else before the create is checked, not taken over' {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $svcSid = Get-ServiceSid 'ShadowAgent'
    # The hook stands in for the race: the folder appears (a user's, or a junction) just before
    # the create call, which then leaves it as it is.
    $cases = @(
        @{ Name = 'a user''s folder'; Want = "not safe to use: its owner is $me"; Make = {
                param($Path)
                New-Item -ItemType Directory -Path $Path | Out-Null
                $global:PcInstall.AclFor[$Path] = New-TestDirAcl (Get-DataRootGrants $svcSid) { param($a) $a.SetOwner([Security.Principal.SecurityIdentifier]::new($me)) }
            } }
        @{ Name = 'a junction'; Want = 'link or junction'; Make = {
                param($Path)
                New-Item -ItemType Junction -Path $Path -Target (Join-Path $global:PcInstall.Machine.Dir 'outside') | Out-Null
            } }
    )
    foreach ($case in $cases) {
        $m = New-EmptyMachine
        try {
            Publish-Release $m.Source '0.2.7'
            Write-ReleaseList $m.Source @('0.2.7')
            New-Item -ItemType Directory -Path (Join-Path $m.Dir 'outside') | Out-Null
            $p = New-InstallPlatform $m
            $p.NewDataRoot = $case.Make
            Assert (-not (Test-Path -LiteralPath $m.Data)) 'data root there before the run'
            $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
            Assert ($r.Error -match [regex]::Escape($case.Want)) "$($case.Name): $($r.Error) $($r.Out)"
            Assert ($global:PcInstall.Calls.Count -eq 0 -and $global:PcInstall.Acl.Count -eq 0) "$($case.Name): went on: $($global:PcInstall.Calls -join ',') / $($global:PcInstall.Acl -join '; ')"
            Assert (@(Get-ChildItem -LiteralPath (Join-Path $m.Dir 'outside') -Force).Count -eq 0) "$($case.Name): written through the junction"
            Assert (-not (Test-Path -LiteralPath $m.Install)) "$($case.Name): install root created"
        }
        catch { throw "$($case.Name): $($_.Exception.Message)" }
        finally { Remove-TestDir $m.Dir }
    }
}

Test 'install-pc: a leftover work folder a non-administrator can change is not deleted (refused, nothing called)' {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $adminOnly = @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl))
    $cases = @(
        @{ Name = 'owned by a user'; Sub = ''; Acl = (New-TestDirAcl $adminOnly { param($a) $a.SetOwner([Security.Principal.SecurityIdentifier]::new($me)) }); Want = "owner is $me" }
        @{ Name = 'a subfolder writable by the user'; Sub = 'a\b'; Acl = (New-TestDirAcl $adminOnly { param($a) Add-TestAllow $a $me Write }); Want = "$me may change it" }
        # The link's own owner and ACL count (its target is never entered).
        @{ Name = 'a junction owned by a user'; Sub = 'a\link'; Link = $true; Acl = (New-TestDirAcl $adminOnly { param($a) $a.SetOwner([Security.Principal.SecurityIdentifier]::new($me)) }); Want = "owner is $me" }
        @{ Name = 'a junction the user may change'; Sub = 'a\link'; Link = $true; Acl = (New-TestDirAcl $adminOnly { param($a) Add-TestAllow $a $UsersSid Modify }); Want = "$UsersSid may change it" }
    )
    foreach ($case in $cases) {
        $m = New-EmptyMachine
        try {
            Publish-Release $m.Source '0.2.7'
            Write-ReleaseList $m.Source @('0.2.7')
            $old = Join-Path $m.State 'install-old'
            New-Item -ItemType Directory -Path (Join-Path $old 'a\b') -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $old 'a\b\f.txt'), 'x')
            if ($case['Link']) {
                New-Item -ItemType Directory -Path (Join-Path $m.Dir 'outside') | Out-Null
                [IO.File]::WriteAllText((Join-Path $m.Dir 'outside\keep.txt'), 'keep')
                New-Item -ItemType Junction -Path (Join-Path $old $case.Sub) -Target (Join-Path $m.Dir 'outside') | Out-Null
            }
            $p = New-InstallPlatform $m
            $bad = if ($case.Sub) { Join-Path $old $case.Sub } else { $old }
            $global:PcInstall.AclFor[$bad] = $case.Acl
            $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
            Assert ($r.Error -match 'not safe to delete' -and $r.Error -match [regex]::Escape($bad) -and $r.Error -match [regex]::Escape($case.Want)) "$($case.Name): $($r.Error) $($r.Out)"
            Assert ($global:PcInstall.Calls.Count -eq 0) "$($case.Name): called $($global:PcInstall.Calls -join ',')"
            Assert (Test-Path -LiteralPath (Join-Path $old 'a\b\f.txt')) "$($case.Name): leftover deleted"
            if ($case['Link']) { Assert ((Test-Path -LiteralPath (Join-Path $old $case.Sub)) -and (Test-Path -LiteralPath (Join-Path $m.Dir 'outside\keep.txt'))) "$($case.Name): link or its target removed" }
            Assert (-not (Test-Path -LiteralPath $m.Install)) "$($case.Name): install root created"
            Assert (@(Get-ChildItem -LiteralPath $m.State -Force -Filter 'install*').Count -eq 1) "$($case.Name): work folder made"
        }
        catch { throw "$($case.Name): $($_.Exception.Message)" }
        finally { Remove-TestDir $m.Dir }
    }
}

Test 'install-pc: test options without SHADOW_UPDATE_TEST, not elevated' {
    $m = New-EmptyMachine
    try {
        $env:SHADOW_UPDATE_TEST = $null
        try { $out = & $installPc -PublicKey $pub -WhatIf *>&1 | Out-String -Width 4096 }
        finally { $env:SHADOW_UPDATE_TEST = '1' }
        Assert ($LASTEXITCODE -eq 2 -and $out -match 'deploy tests only') "test option: $out"
        Publish-Release $m.Source '0.2.7'
        Write-ReleaseList $m.Source @('0.2.7')
        $p = New-InstallPlatform $m
        $p.IsElevated = { $false }
        $r = Invoke-InstallPc $m $p @{ Version = '0.2' }
        Assert ($r.Error -match 'elevated') "$($r.Error) $($r.Out)"
        Assert-NothingInstalled $m $r
    }
    finally { Remove-TestDir $m.Dir }
}

# The real install-agent.ps1 of the package, from the repository's own publish folders, in a
# child process (its "What if" lines go to the host). Not elevated: -WhatIf only.
$agentPublish = Join-Path $PSScriptRoot 'agent\publish'
$trayPublish = Join-Path $PSScriptRoot 'tray\publish'
if ((Test-Path -LiteralPath (Join-Path $agentPublish 'ShadowAgent.dll')) -and (Test-Path -LiteralPath (Join-Path $trayPublish 'ShadowTray.dll'))) {
    Test 'install-pc -WhatIf end to end: real install-agent.ps1 dry run from the verified package, task registration planned' {
        $m = New-EmptyMachine
        try {
            Publish-Release $m.Source '0.2.99' -Mutate {
                param($root)
                Remove-Item -LiteralPath (Join-Path $root 'service'), (Join-Path $root 'tray') -Recurse -Force
                Copy-Item -LiteralPath $agentPublish -Destination (Join-Path $root 'service') -Recurse
                Copy-Item -LiteralPath $trayPublish -Destination (Join-Path $root 'tray') -Recurse
            }
            Write-ReleaseList $m.Source @('0.2.99')
            $exe = (Get-Process -Id $PID).Path
            $out = & $exe -NoProfile -NonInteractive -File $installPc -Version 0.2 -Source $m.Source -PublicKey $pub -InstallRoot $m.Install -DataRoot $m.Data -PiAddress 192.0.2.10 -PiPort 8700 -WhatIf 2>&1 | Out-String -Width 4096
            Assert ($LASTEXITCODE -eq 0) "exit $LASTEXITCODE`: $out"
            Assert ($out -match 'Verified\s+: pc-v0\.2\.99' -and $out -match 'Image path') $out
            Assert ($out -match [regex]::Escape('Shadow Assistant PC update') -and $out -match 'would run install-core-task' -and $out -match 'Tray task    : checking') $out
            Assert (-not (Test-Path -LiteralPath $m.Install) -and -not (Test-Path -LiteralPath $m.Data)) 'something written'
        }
        finally { Remove-TestDir $m.Dir }
    }
}
else {
    Write-Output "skip install-pc -WhatIf end to end: $agentPublish or $trayPublish is not published"
}

# ------------------------------------------------------------------ development code signing (T12.7)
# Parse checks and the paths that need no certificate: nothing here creates a certificate,
# touches a certificate store or runs signtool.

Test 'code signing scripts parse' {
    foreach ($f in @((Join-Path $PSScriptRoot 'new-dev-codesign-cert.ps1'), (Join-Path $PSScriptRoot 'trust-dev-codesign-cert.ps1'),
            (Join-Path $PSScriptRoot 'update-launcher.ps1'), (Join-Path $repoRoot '.github\scripts\pc-codesign.ps1'))) {
        $tokens = $null
        $errors = $null
        [void][Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors)
        Assert (@($errors).Count -eq 0) "$f`: $(@($errors) -join '; ')"
    }
}

# Runs pc-codesign.ps1 in a child PowerShell with the given PC_CODESIGN_* values; @(exit code, output).
function Invoke-Codesign([string] $Pfx, [string] $Password, [string] $CertFile, [string] $Dir) {
    $saved = @($env:PC_CODESIGN_PFX, $env:PC_CODESIGN_PASSWORD)
    $env:PC_CODESIGN_PFX = $Pfx
    $env:PC_CODESIGN_PASSWORD = $Password
    try {
        $ps = (Get-Process -Id $PID).Path
        $out = & $ps -NoProfile -NonInteractive -File (Join-Path $repoRoot '.github\scripts\pc-codesign.ps1') -ServiceDir (Join-Path $Dir 'service') -TrayDir (Join-Path $Dir 'tray') -CertFile $CertFile 2>&1 | Out-String
        return @($LASTEXITCODE, $out)
    }
    finally { $env:PC_CODESIGN_PFX = $saved[0]; $env:PC_CODESIGN_PASSWORD = $saved[1] }
}

Test 'pc-codesign: no secrets: unsigned with a warning, exit 0; one secret or no committed certificate: exit 1' {
    $d = New-TempDir
    try {
        foreach ($f in @('service\ShadowAgent.exe', 'service\ShadowAgent.dll', 'service\Shadow.Pipe.dll', 'tray\ShadowTray.exe', 'tray\ShadowTray.dll', 'tray\Shadow.Pipe.dll')) {
            $p = Join-Path $d $f
            New-Item -ItemType Directory -Path (Split-Path -Parent $p) -Force | Out-Null
            [IO.File]::WriteAllText($p, 'fake')
        }
        $before = (Get-FileHash -LiteralPath (Join-Path $d 'service\ShadowAgent.exe')).Hash
        $missingCer = Join-Path $d 'pc-codesign-dev.cer'
        $r = Invoke-Codesign '' '' $missingCer $d
        Assert ($r[0] -eq 0 -and $r[1] -match '::warning::.*not code-signed') "no secrets: $($r[0]) $($r[1])"
        Assert ((Get-FileHash -LiteralPath (Join-Path $d 'service\ShadowAgent.exe')).Hash -eq $before) 'file changed without secrets'
        $r = Invoke-Codesign 'AAAA' '' $missingCer $d
        Assert ($r[0] -eq 1 -and $r[1] -match '::error::Only one of') "one secret: $($r[0]) $($r[1])"
        $r = Invoke-Codesign 'AAAA' 'pw' $missingCer $d
        Assert ($r[0] -eq 1 -and $r[1] -match '::error::.*is not committed') "no certificate: $($r[0]) $($r[1])"
    }
    finally { Remove-TestDir $d }
}

Test 'new-dev-codesign-cert: -OutDir through a junction is refused before anything is asked or created' {
    $d = New-TempDir
    try {
        $target = Join-Path $d 'target'
        New-Item -ItemType Directory -Path $target | Out-Null
        $junction = Join-Path $d 'link'
        New-Item -ItemType Junction -Path $junction -Target $target | Out-Null
        $ps = (Get-Process -Id $PID).Path
        $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 turns a child's stderr into an exception under 'Stop'
        $out = & $ps -NoProfile -NonInteractive -File (Join-Path $PSScriptRoot 'new-dev-codesign-cert.ps1') -OutDir (Join-Path $junction 'sub') 2>&1 | Out-String
        $out = $out -replace '\s+', ''   # console wrapping may split words
        Assert ($LASTEXITCODE -ne 0 -and $out -match 'junctionorsymboliclink') "junction: $LASTEXITCODE $out"
        Assert (-not (Test-Path -LiteralPath (Join-Path $target 'sub'))) 'folder created through the junction'
    }
    finally { Remove-TestDir $d }
}

Remove-TestDir $work
if ($script:failed) { Write-Output "$script:failed test(s) failed"; exit 1 }
Write-Output 'all passed'
