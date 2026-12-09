# PC release packages (docs/13 6.4, docs/05 section 8): find a release, download its assets,
# verify them and unpack the package. Shared by update-pc.ps1 (the updater, T12.5) and
# install-pc.ps1 (the first install, T12.6), so both verify with exactly this code.
# Dot-sourced after agent-common.ps1 (Get-PublishClash); not run on its own.
#
# Order of trust (as on the Pi, docs/13 6.2): SHA256SUMS.sig is verified with the public key
# FIRST; only then is anything in SHA256SUMS used; then the package's SHA-256 is compared with
# the signed line; then the package's VERSION. The public key is never taken from a package.
#
# Runs on Windows PowerShell 5.1 (.NET Framework 4.7+: the scheduled task runs powershell.exe
# as SYSTEM) and PowerShell 7. On .NET Framework there is no SubjectPublicKeyInfo import and no
# DER signature format, so both are decoded here, strictly: the key must be the one fixed
# encoding a P-256 public key has, the signature a minimal DER SEQUENCE of two INTEGERs.

Set-StrictMode -Version Latest

$PcRepo = 'ridvankuntug/shadow-assistant'
$PcVersionPattern = '^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$'
$PcMaxSmallBytes = 65536
$PcMaxListBytes = 16MB
$PcMaxPackageBytes = 512MB
$PcPerPage = 100
$PcMaxPages = 5

# SubjectPublicKeyInfo of an uncompressed P-256 point, everything before X||Y:
# SEQUENCE(89) { SEQUENCE(19) { OID id-ecPublicKey, OID prime256v1 }, BIT STRING(66) 00 04 }
$PcP256SpkiPrefix = [byte[]](0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
    0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00, 0x04)

function Get-PcByteSlice([byte[]] $Bytes, [int] $Offset, [int] $Count) {
    $out = New-Object byte[] $Count
    [Array]::Copy($Bytes, $Offset, $out, 0, $Count)
    return , $out
}

# The 64 bytes X||Y of the P-256 key in $Text, a PEM file with exactly one
# "BEGIN PUBLIC KEY" block and nothing else (whitespace aside). Throws on anything else:
# another key type or curve, a private key, a second block, text around the block.
function ConvertFrom-PcPublicKeyPem([string] $Text) {
    if ($null -eq $Text) { throw 'the public key file is empty' }
    $begin = '-----BEGIN PUBLIC KEY-----'
    $end = '-----END PUBLIC KEY-----'
    if (([regex]::Matches($Text, '-----BEGIN ')).Count -ne 1) { throw 'the public key file must hold exactly one PEM block' }
    $m = [regex]::Match($Text, '\A\s*' + [regex]::Escape($begin) + '\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n' + [regex]::Escape($end) + '\s*\z')
    if (-not $m.Success) { throw "the public key file is not one PEM block '$begin' ... '$end' and nothing else" }
    $b64 = $m.Groups[1].Value -replace '[\r\n]', ''
    try { $der = [Convert]::FromBase64String($b64) }
    catch { throw 'the public key PEM block is not valid base64' }
    if ($der.Length -ne $PcP256SpkiPrefix.Length + 64) { throw 'the public key is not an EC P-256 (prime256v1) public key' }
    for ($i = 0; $i -lt $PcP256SpkiPrefix.Length; $i++) {
        if ($der[$i] -ne $PcP256SpkiPrefix[$i]) { throw 'the public key is not an EC P-256 (prime256v1) public key' }
    }
    return , (Get-PcByteSlice $der $PcP256SpkiPrefix.Length 64)
}

# One DER INTEGER of an ECDSA signature at $Offset: positive, minimal, at most 32 value bytes
# after the sign byte, not zero. Returns @(value as 32 bytes big-endian, next offset).
function Read-PcDerInteger([byte[]] $Der, [int] $Offset) {
    if ($Offset + 2 -gt $Der.Length -or $Der[$Offset] -ne 0x02) { throw 'signature: INTEGER expected' }
    $len = [int]$Der[$Offset + 1]
    if ($len -lt 1 -or $len -gt 33) { throw 'signature: INTEGER length out of range' }
    $start = $Offset + 2
    if ($start + $len -gt $Der.Length) { throw 'signature: INTEGER runs past the end' }
    if ($Der[$start] -band 0x80) { throw 'signature: negative INTEGER' }
    if ($len -gt 1 -and $Der[$start] -eq 0 -and -not ($Der[$start + 1] -band 0x80)) { throw 'signature: INTEGER not minimally encoded' }
    $valueStart = $start
    $valueLen = $len
    if ($Der[$start] -eq 0 -and $len -gt 1) { $valueStart++; $valueLen-- }
    if ($valueLen -gt 32) { throw 'signature: INTEGER longer than 32 bytes' }
    $out = New-Object byte[] 32
    [Array]::Copy($Der, $valueStart, $out, 32 - $valueLen, $valueLen)
    $zero = $true
    foreach ($b in $out) { if ($b -ne 0) { $zero = $false; break } }
    if ($zero) { throw 'signature: INTEGER is zero' }
    return @(, $out) + @($start + $len)
}

# The ECDSA P-256 signature r||s (IEEE P1363, 64 bytes) of a DER signature as
# `openssl dgst -sha256 -sign` writes it: SEQUENCE { INTEGER r, INTEGER s } and nothing after.
function ConvertFrom-PcDerSignature([byte[]] $Der) {
    if ($null -eq $Der -or $Der.Length -lt 8 -or $Der.Length -gt 72) { throw 'signature: not a P-256 DER signature (length)' }
    if ($Der[0] -ne 0x30) { throw 'signature: SEQUENCE expected' }
    # At most 70 content bytes: the short length form only (DER).
    if ($Der[1] -band 0x80) { throw 'signature: long length form' }
    if ([int]$Der[1] -ne $Der.Length - 2) { throw 'signature: SEQUENCE length does not match' }
    $r = Read-PcDerInteger $Der 2
    $s = Read-PcDerInteger $Der $r[1]
    if ($s[1] -ne $Der.Length) { throw 'signature: bytes after the second INTEGER' }
    $out = New-Object byte[] 64
    [Array]::Copy($r[0], 0, $out, 0, 32)
    [Array]::Copy($s[0], 0, $out, 32, 32)
    return , $out
}

# $true when $Signature (DER) is a valid ECDSA P-256 / SHA-256 signature of $Data by the key in
# $PublicKeyPath; $false when it is not (or is not a well-formed DER signature). Throws when
# the key file is missing or not exactly one P-256 public key: then nothing can be trusted.
function Test-PcSignature([byte[]] $Data, [byte[]] $Signature, [string] $PublicKeyPath) {
    if (-not (Test-Path -LiteralPath $PublicKeyPath -PathType Leaf)) { throw "public key $PublicKeyPath is missing" }
    $xy = ConvertFrom-PcPublicKeyPem ([IO.File]::ReadAllText($PublicKeyPath))
    try { $p1363 = ConvertFrom-PcDerSignature $Signature }
    catch { return $false }
    $q = New-Object Security.Cryptography.ECPoint
    $q.X = Get-PcByteSlice $xy 0 32
    $q.Y = Get-PcByteSlice $xy 32 32
    $parameters = New-Object Security.Cryptography.ECParameters
    $parameters.Curve = [Security.Cryptography.ECCurve+NamedCurves]::nistP256
    $parameters.Q = $q
    # Create validates the point (on the curve); a key that is not is refused like a bad file.
    try { $ecdsa = [Security.Cryptography.ECDsa]::Create($parameters) }
    catch { throw "the public key in $PublicKeyPath is not a valid P-256 point" }
    try {
        # The (byte[], byte[], HashAlgorithmName) overload takes r||s on both .NET Framework and .NET.
        return [bool]$ecdsa.VerifyData($Data, $p1363, [Security.Cryptography.HashAlgorithmName]::SHA256)
    }
    finally { $ecdsa.Dispose() }
}

# The SHA-256 of $Name in a (verified) SHA256SUMS, lower-case hex. sha256sum format:
# "<64 hex>  <name>" (or " *<name>"), LF or CRLF. Throws when the name is missing or listed twice.
function Get-PcSumFor([byte[]] $Sums, [string] $Name) {
    $text = [Text.Encoding]::ASCII.GetString($Sums)
    $found = $null
    foreach ($line in ($text -split "`n")) {
        $line = $line.TrimEnd("`r")
        $m = [regex]::Match($line, '^([0-9a-f]{64}) [ *](.+)$')
        if (-not $m.Success -or $m.Groups[2].Value -cne $Name) { continue }
        if ($found) { throw "SHA256SUMS lists $Name twice" }
        $found = $m.Groups[1].Value
    }
    if (-not $found) { throw "the signed SHA256SUMS does not list $Name" }
    return $found
}

# SHA-256 of a file, lower-case hex. Not Get-FileHash: on Windows PowerShell 5.1 it obeys -WhatIf
# and returns nothing.
function Get-PcFileSha256([string] $Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead($Path)
    try { $hash = $sha.ComputeHash($stream) }
    finally { $stream.Dispose(); $sha.Dispose() }
    return (($hash | ForEach-Object { $_.ToString('x2') }) -join '')
}

# Verifies the three assets of release $Version: signature of SHA256SUMS with $PublicKeyPath
# first, then the package's SHA-256 against the signed line. Throws with the reason on any
# failure ("not installing"); returns nothing when everything holds.
function Assert-PcReleaseAssets([string] $Version, [string] $SumsPath, [string] $SigPath, [string] $PackagePath, [string] $PublicKeyPath) {
    $name = "shadow-pc-$Version.zip"
    $sums = [IO.File]::ReadAllBytes($SumsPath)
    $sig = [IO.File]::ReadAllBytes($SigPath)
    if ($sums.Length -gt $PcMaxSmallBytes -or $sig.Length -gt $PcMaxSmallBytes) { throw 'SHA256SUMS or its signature is too large' }
    if (-not (Test-PcSignature $sums $sig $PublicKeyPath)) {
        throw "pc-v${Version}: the signature of SHA256SUMS does not verify with $PublicKeyPath; not installing"
    }
    $want = Get-PcSumFor $sums $name
    $have = Get-PcFileSha256 $PackagePath
    if ($have -ne $want) { throw "pc-v${Version}: the SHA-256 of $name does not match the signed SHA256SUMS; not installing" }
}

# ---------------------------------------------------------------- unpack

# Unpacks a verified package into $Destination (an empty or new folder) and checks it: one
# top-level folder shadow-pc-<Version>\, VERSION = <Version>, service\ and tray\ executables,
# the scripts the updater and the installer need, no shared file that differs (the installer's
# own check), no link or junction. Every entry is checked to stay inside the folder before it
# is written. Returns the path of shadow-pc-<Version>\.
function Expand-PcPackage([string] $ZipPath, [string] $Version, [string] $Destination) {
    Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
    $top = "shadow-pc-$Version"
    $dest = [IO.Path]::GetFullPath($Destination).TrimEnd('\')
    if (-not (Test-Path -LiteralPath $dest)) { New-Item -ItemType Directory -Path $dest | Out-Null }
    $root = Join-Path $dest $top
    $total = [long]0
    $zip = [IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($entry in $zip.Entries) {
            $name = $entry.FullName -replace '/', '\'
            if (-not $name.StartsWith("$top\", [StringComparison]::Ordinal)) { throw "package entry '$($entry.FullName)' is outside $top\" }
            $target = [IO.Path]::GetFullPath((Join-Path $dest $name))
            if (-not $target.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase) -and $target -ne $root) {
                throw "package entry '$($entry.FullName)' leaves the package folder"
            }
            $total += $entry.Length
            if ($total -gt 2 * $PcMaxPackageBytes) { throw 'package unpacks to more than the size limit' }
            if ($name.EndsWith('\')) { New-Item -ItemType Directory -Path $target -Force | Out-Null; continue }
            $parent = [IO.Path]::GetDirectoryName($target)
            if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
            [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
        }
    }
    finally { $zip.Dispose() }

    if (-not (Test-Path -LiteralPath $root -PathType Container)) { throw "package has no $top\ folder" }
    $versionFile = Join-Path $root 'VERSION'
    if (-not (Test-Path -LiteralPath $versionFile -PathType Leaf)) { throw 'package has no VERSION' }
    $packed = ([IO.File]::ReadAllText($versionFile)).Trim()
    if ($packed -ne $Version) { throw "the package's VERSION is '$packed', not $Version; not installing" }
    foreach ($f in @('service\ShadowAgent.exe', 'service\ShadowAgent.dll', 'tray\ShadowTray.exe', 'tray\ShadowTray.dll',
            'scripts\agent-common.ps1', 'scripts\install-agent.ps1', 'scripts\pc-release-common.ps1', 'scripts\update-pc.ps1')) {
        if (-not (Test-Path -LiteralPath (Join-Path $root $f) -PathType Leaf)) { throw "package is missing $f; not installing" }
    }
    $links = @(Get-ChildItem -LiteralPath $root -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
    if ($links.Count) { throw "package holds a link or junction ($($links[0].FullName)); not installing" }
    $clash = Get-PublishClash (Join-Path $root 'service') (Join-Path $root 'tray')
    if ($clash) { throw "$clash Not installing." }
    return $root
}

# ---------------------------------------------------------------- where releases come from

# GitHub (the default) or, for tests and offline checks, a folder laid out like it:
#   <folder>\releases.json        one page of the GitHub release list (tag_name, draft, prerelease)
#   <folder>\<tag>\<asset>        the assets
function New-PcReleaseSource([string] $Folder) {
    if ($Folder) {
        return @{ Kind = 'folder'; Folder = [IO.Path]::GetFullPath($Folder).TrimEnd('\') }
    }
    return @{ Kind = 'github'; Api = "https://api.github.com/repos/$PcRepo/releases"; Download = "https://github.com/$PcRepo/releases/download" }
}

function Format-PcReleaseSource($Source) {
    if ($Source.Kind -eq 'folder') { return "folder $($Source.Folder)" }
    return "GitHub $PcRepo"
}

# GET $Uri into $OutFile: HTTPS only (also after a redirect; assets redirect to GitHub's
# download host), at most $MaxBytes, within $TimeoutSeconds. Returns the HTTP status (0 when
# there was no answer: offline, DNS, TLS, timeout). Never throws for a network problem.
function Invoke-PcHttpGet([string] $Uri, [string] $OutFile, [long] $MaxBytes, [int] $TimeoutSeconds) {
    if (-not $Uri.StartsWith('https://', [StringComparison]::OrdinalIgnoreCase)) { throw "refusing a non-HTTPS URL: $Uri" }
    Add-Type -AssemblyName System.Net.Http
    # Windows PowerShell 5.1 may default to older protocols; GitHub needs TLS 1.2.
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.AllowAutoRedirect = $true
    $client = New-Object Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromSeconds($TimeoutSeconds)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('shadow-pc-update')
    $client.DefaultRequestHeaders.Accept.ParseAdd('application/vnd.github+json')
    $client.DefaultRequestHeaders.Add('X-GitHub-Api-Version', '2022-11-28')
    $response = $null
    try {
        try { $response = $client.GetAsync($Uri, [Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult() }
        catch { return 0 }
        if ($response.RequestMessage.RequestUri.Scheme -ne 'https') { return 0 }
        $code = [int]$response.StatusCode
        if ($code -ne 200) { return $code }
        $length = $response.Content.Headers.ContentLength
        if ($null -ne $length -and $length -gt $MaxBytes) { throw "$Uri is larger than $MaxBytes bytes" }
        $in = $null
        $out = $null
        $tooLarge = $false
        try {
            $out = [IO.File]::Open($OutFile, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
            try {
                $in = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
                $buffer = New-Object byte[] 81920
                $total = [long]0
                # HttpClient.Timeout does not cover the body after ResponseHeadersRead: each read
                # waits at most until the deadline; a stalled one is abandoned (the finally
                # disposes the stream and the response, which aborts it).
                $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
                while ($true) {
                    $read = $in.ReadAsync($buffer, 0, $buffer.Length)
                    $left = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
                    if (-not $read.Wait($left)) { return 0 }
                    $n = $read.Result
                    if ($n -le 0) { break }
                    $total += $n
                    if ($total -gt $MaxBytes) { $tooLarge = $true; break }
                    $out.Write($buffer, 0, $n)
                }
            }
            # The connection dropped or timed out half-way: no answer, as when offline.
            catch { return 0 }
        }
        finally {
            if ($out) { $out.Dispose() }
            if ($in) { $in.Dispose() }
        }
        if ($tooLarge) { throw "$Uri is larger than $MaxBytes bytes" }
        return 200
    }
    finally {
        if ($response) { $response.Dispose() }
        $client.Dispose()
    }
}

# Versions <X.Y>.<n> of the published PC releases (not drafts, not pre-releases), newest first
# as listed. $null when the list could not be fetched or read (offline, rate limit, outage):
# the caller ends quietly and tries again at the next run.
function Get-PcReleaseVersions($Source, [string] $WorkDir) {
    $versions = New-Object Collections.Generic.List[string]
    for ($page = 1; $page -le $PcMaxPages; $page++) {
        $file = Join-Path $WorkDir 'releases.json'
        if ($Source.Kind -eq 'folder') {
            if ($page -gt 1) { break }
            $listed = Join-Path $Source.Folder 'releases.json'
            if (-not (Test-Path -LiteralPath $listed -PathType Leaf)) { return $null }
            Copy-Item -LiteralPath $listed -Destination $file -Force
        }
        else {
            $code = Invoke-PcHttpGet "$($Source.Api)?per_page=$PcPerPage&page=$page" $file $PcMaxListBytes 60
            if ($code -ne 200) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue; return $null }
        }
        try { $data = @([IO.File]::ReadAllText($file) | ConvertFrom-Json) }
        catch { return $null }
        finally { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
        # ConvertFrom-Json of a JSON array gives the array itself on PowerShell 7 and one object
        # holding it on 5.1; @() and one level of unrolling cover both.
        if ($data.Count -eq 1 -and $data[0] -is [Array]) { $data = @($data[0]) }
        foreach ($r in $data) {
            if ($null -eq $r -or -not ($r.PSObject.Properties['tag_name'])) { continue }
            if ($r.PSObject.Properties['draft'] -and $r.draft -ne $false) { continue }
            if ($r.PSObject.Properties['prerelease'] -and $r.prerelease -ne $false) { continue }
            $tag = [string]$r.tag_name
            if ($tag -notmatch '^pc-v(.+)$') { continue }
            $v = $Matches[1]
            if ($v -match $PcVersionPattern) { $versions.Add($v) }
        }
        if ($data.Count -lt $PcPerPage) { break }
    }
    return , $versions.ToArray()
}

# Downloads one asset of release pc-v<Version> into $OutFile. $true when it is there; $false
# when it is not available (offline, still uploading): the caller ends quietly.
function Save-PcReleaseAsset($Source, [string] $Version, [string] $Asset, [string] $OutFile, [long] $MaxBytes) {
    $tag = "pc-v$Version"
    if ($Source.Kind -eq 'folder') {
        $from = Join-Path (Join-Path $Source.Folder $tag) $Asset
        if (-not (Test-Path -LiteralPath $from -PathType Leaf)) { return $false }
        if ((Get-Item -LiteralPath $from).Length -gt $MaxBytes) { throw "$Asset of $tag is larger than $MaxBytes bytes" }
        Copy-Item -LiteralPath $from -Destination $OutFile -Force
        return $true
    }
    return (Invoke-PcHttpGet "$($Source.Download)/$tag/$Asset" $OutFile $MaxBytes 1800) -eq 200
}

# Downloads the three assets of pc-v<Version> into $Dir (SHA256SUMS and its signature first,
# the package only after the signature verified) and verifies them. Returns the package path;
# $null when an asset is not available (quiet); throws when verification fails.
function Get-PcVerifiedPackage($Source, [string] $Version, [string] $Dir, [string] $PublicKeyPath) {
    $sums = Join-Path $Dir 'SHA256SUMS'
    $sig = Join-Path $Dir 'SHA256SUMS.sig'
    $zip = Join-Path $Dir "shadow-pc-$Version.zip"
    if (-not (Save-PcReleaseAsset $Source $Version 'SHA256SUMS' $sums $PcMaxSmallBytes)) { return $null }
    if (-not (Save-PcReleaseAsset $Source $Version 'SHA256SUMS.sig' $sig $PcMaxSmallBytes)) { return $null }
    # Signature first: nothing from SHA256SUMS is used (not even to pick the package) before it is verified.
    $sumsBytes = [IO.File]::ReadAllBytes($sums)
    if (-not (Test-PcSignature $sumsBytes ([IO.File]::ReadAllBytes($sig)) $PublicKeyPath)) {
        throw "pc-v${Version}: the signature of SHA256SUMS does not verify with $PublicKeyPath; not installing"
    }
    [void](Get-PcSumFor $sumsBytes "shadow-pc-$Version.zip")
    if (-not (Save-PcReleaseAsset $Source $Version "shadow-pc-$Version.zip" $zip $PcMaxPackageBytes)) { return $null }
    Assert-PcReleaseAssets $Version $sums $sig $zip $PublicKeyPath
    return $zip
}

# The release to install: the newest <Series>.<m> in $Versions with m > $CurrentN that is not in
# $Failed. Another X.Y is never chosen (a new series is installed by hand). Returns
# @{ Version = <version or $null>; Skipped = @(<reasons>) }. Pure.
function Select-PcRelease([string[]] $Versions, [string] $Series, [int] $CurrentN, [string[]] $Failed) {
    $best = -1
    $skipped = New-Object Collections.Generic.List[string]
    foreach ($v in @($Versions)) {
        if ($v -notmatch $PcVersionPattern) { continue }
        if ("$($Matches[1]).$($Matches[2])" -ne $Series) { continue }
        $n = [int]$Matches[3]
        if ($n -le $CurrentN) { continue }
        if (@($Failed) -contains $v) { $skipped.Add("$v failed before (in the failed list)"); continue }
        if ($n -gt $best) { $best = $n }
    }
    $chosen = if ($best -ge 0) { "$Series.$best" } else { $null }
    return @{ Version = $chosen; Skipped = $skipped.ToArray() }
}

# ---------------------------------------------------------------- the updater's scheduled task

# The arguments of powershell.exe for the updater's scheduled task (install-pc.ps1 registers
# it). Not the bare current\scripts\update-pc.ps1: a run killed between removing and creating
# the "current" junction leaves no "current", and the next run must still reach an updater to
# roll that run back (its pending file). So: current's updater, else the one in the newest
# release folder (each was verified with the release). -EncodedCommand: no quoting rules
# between the task, powershell.exe and paths with spaces. $UpdaterArguments are fixed text
# from the caller (never user input).
function Get-PcUpdaterTaskArguments([string] $InstallRoot, [string] $UpdaterArguments = '-Scheduled') {
    $root = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\').Replace("'", "''")
    $script = @"
`$root = '$root'
`$u = Join-Path `$root 'current\scripts\update-pc.ps1'
if (-not (Test-Path -LiteralPath `$u -PathType Leaf)) {
    `$u = Get-ChildItem -LiteralPath (Join-Path `$root 'releases') -Directory -ErrorAction SilentlyContinue |
        Where-Object { `$_.Name -match '^\d+\.\d+(\.\d+)?$' -and -not (`$_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and (Test-Path -LiteralPath (Join-Path `$_.FullName 'scripts\update-pc.ps1') -PathType Leaf) } |
        Sort-Object { [version]`$_.Name } -Descending | Select-Object -First 1 | ForEach-Object { Join-Path `$_.FullName 'scripts\update-pc.ps1' }
}
if (-not `$u) { Write-Output 'update-pc: no updater found under $root'; exit 3 }
& `$u $UpdaterArguments
exit `$LASTEXITCODE
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($script))
    return "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
}
