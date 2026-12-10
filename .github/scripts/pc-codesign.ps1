<#
.SYNOPSIS
    Signs the PC executables with the development code signing certificate (Authenticode,
    T12.7) before they are packed. Used by .github/workflows/pc.yml (job "Code-sign and pack");
    docs/05 section 8 "Development code signing (T12.7e)".

.DESCRIPTION
    Signs our own files only (third-party DLLs are left as they are):
        service\ShadowAgent.exe, service\ShadowAgent.dll, service\Shadow.Pipe.dll,
        tray\ShadowTray.exe, tray\ShadowTray.dll, tray\Shadow.Pipe.dll
    Shadow.Pipe.dll is in both folders and must stay byte-identical (Get-PublishClash in
    pc-package.ps1): it is signed once in service\ and that file is copied to tray\, after
    checking the two copies were identical.

    Inputs from the environment (the workflow passes the secrets this way, never on a command
    line): PC_CODESIGN_PFX (the PFX as base64) and PC_CODESIGN_PASSWORD.
      - Both empty: nothing is signed, a ::warning:: is written, exit 0 (the release goes on
        unsigned).
      - Only one set, the committed public certificate (-CertFile) missing, or the PFX's
        certificate not that one: exit 1.
    The PFX is written to RUNNER_TEMP (or the temp folder), imported into CurrentUser\My, and
    signtool signs by thumbprint (/sha1): the password is never on a command line. The PFX
    file, the certificate and its private key are removed in a finally block.

    Every signed file is then checked with Get-AuthenticodeSignature: its signer must be the
    committed certificate (its thumbprint). The status is not checked: the runner does not
    trust the development certificate (UnknownError / NotTrusted is expected).

    signtool: the newest Windows SDK's x64 signtool.exe under
    "${env:ProgramFiles(x86)}\Windows Kits\10\bin\<version>\x64\". Timestamp: DigiCert (RFC
    3161, SHA-256), up to three tries.

.EXAMPLE
    pwsh -NoProfile -File .github/scripts/pc-codesign.ps1 -ServiceDir $svc -TrayDir $tray -CertFile deploy/windows/pc-codesign-dev.cer
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $ServiceDir,
    [Parameter(Mandatory)] [string] $TrayDir,
    [Parameter(Mandatory)] [string] $CertFile
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Fail([string] $Message) {
    Write-Output "::error::$Message"
    exit 1
}

$timestampUrl = 'http://timestamp.digicert.com'
$pfxBase64 = [string]$env:PC_CODESIGN_PFX
$password = [string]$env:PC_CODESIGN_PASSWORD

if (-not $pfxBase64 -and -not $password) {
    Write-Output '::warning::PC_CODESIGN_PFX and PC_CODESIGN_PASSWORD are not set: the executables are not code-signed (docs/05 section 8 "Development code signing")'
    exit 0
}
if (-not $pfxBase64 -or -not $password) { Fail 'Only one of PC_CODESIGN_PFX and PC_CODESIGN_PASSWORD is set; set both or neither' }
if (-not (Test-Path -LiteralPath $CertFile -PathType Leaf)) {
    Fail "$CertFile is not committed: create it with deploy/windows/new-dev-codesign-cert.ps1 and commit it (or remove the PC_CODESIGN_* secrets)"
}
$expected = [Security.Cryptography.X509Certificates.X509Certificate2]::new((Resolve-Path -LiteralPath $CertFile).Path)
if ($expected.HasPrivateKey) { Fail "$CertFile holds a private key; commit the public certificate only" }

$ServiceDir = (Resolve-Path -LiteralPath $ServiceDir).Path
$TrayDir = (Resolve-Path -LiteralPath $TrayDir).Path
$own = @((Join-Path $ServiceDir 'ShadowAgent.exe'), (Join-Path $ServiceDir 'ShadowAgent.dll'), (Join-Path $ServiceDir 'Shadow.Pipe.dll'),
    (Join-Path $TrayDir 'ShadowTray.exe'), (Join-Path $TrayDir 'ShadowTray.dll'))
$pipeCopy = Join-Path $TrayDir 'Shadow.Pipe.dll'
foreach ($f in $own + @($pipeCopy)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { Fail "$f is missing" }
}
if ((Get-FileHash -LiteralPath $own[2]).Hash -ne (Get-FileHash -LiteralPath $pipeCopy).Hash) {
    Fail 'service\Shadow.Pipe.dll and tray\Shadow.Pipe.dll differ before signing'
}

$kits = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
$signtool = Get-ChildItem -LiteralPath $kits -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^\d+(\.\d+){3}$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'x64\signtool.exe') -PathType Leaf) } |
    Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' }
if (-not $signtool) { Fail "No x64 signtool.exe under $kits" }
Write-Output "signtool: $signtool"

$tempRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$pfxPath = Join-Path $tempRoot ('pc-codesign-' + [Guid]::NewGuid().ToString('N') + '.pfx')
$cert = $null
try {
    try { [IO.File]::WriteAllBytes($pfxPath, [Convert]::FromBase64String($pfxBase64.Trim())) }
    catch { Fail 'PC_CODESIGN_PFX is not base64 text' }
    $flags = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]'UserKeySet, PersistKeySet'
    try { $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($pfxPath, $password, $flags) }
    catch { Fail 'PC_CODESIGN_PFX could not be opened with PC_CODESIGN_PASSWORD' }
    if (-not $cert.HasPrivateKey) { Fail 'PC_CODESIGN_PFX holds no private key' }
    if ($cert.Thumbprint -ne $expected.Thumbprint) {
        Fail "PC_CODESIGN_PFX's certificate ($($cert.Thumbprint)) is not $CertFile ($($expected.Thumbprint))"
    }
    $store = [Security.Cryptography.X509Certificates.X509Store]::new('My', 'CurrentUser')
    $store.Open('ReadWrite')
    try { $store.Add($cert) } finally { $store.Close() }

    foreach ($f in $own) {
        $signed = $false
        for ($try = 1; $try -le 3 -and -not $signed; $try++) {
            & $signtool sign /sha1 $cert.Thumbprint /s My /fd SHA256 /tr $timestampUrl /td SHA256 /q $f
            if ($LASTEXITCODE -eq 0) { $signed = $true }
            elseif ($try -lt 3) { Write-Output "signtool failed for $f (exit $LASTEXITCODE); trying again"; Start-Sleep -Seconds (5 * $try) }
        }
        if (-not $signed) { Fail "signtool could not sign $f" }
    }
    Copy-Item -LiteralPath $own[2] -Destination $pipeCopy -Force

    foreach ($f in $own + @($pipeCopy)) {
        $sig = Get-AuthenticodeSignature -LiteralPath $f
        if ($null -eq $sig.SignerCertificate) { Fail "$f is not signed ($($sig.Status))" }
        if ($sig.SignerCertificate.Thumbprint -ne $expected.Thumbprint) {
            Fail "$f is signed by $($sig.SignerCertificate.Thumbprint), not $CertFile ($($expected.Thumbprint))"
        }
        Write-Output "signed: $f ($($sig.Status), not trusted on the runner as expected)"
    }
}
finally {
    # Independent steps: one failing must not skip the others; a failure is only a warning
    # (the signing itself is finished or has failed on its own).
    if ($cert) {
        try {
            $store = [Security.Cryptography.X509Certificates.X509Store]::new('My', 'CurrentUser')
            $store.Open('ReadWrite')
            try { $store.Remove($cert) } finally { $store.Close() }
        }
        catch { Write-Output "::warning::Could not remove the certificate from the store: $($_.Exception.Message)" }
        # The persisted private key is not removed with the certificate; delete it as well.
        try {
            $rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
            if ($rsa -is [Security.Cryptography.RSACng]) { $rsa.Key.Delete() }
            elseif ($rsa -is [Security.Cryptography.RSACryptoServiceProvider]) { $rsa.PersistKeyInCsp = $false; $rsa.Clear() }
        }
        catch { Write-Output "::warning::Could not delete the private key: $($_.Exception.Message)" }
    }
    try {
        if (Test-Path -LiteralPath $pfxPath) { Remove-Item -LiteralPath $pfxPath -Force }
    }
    catch { Write-Output "::warning::Could not delete the PFX file: $($_.Exception.Message)" }
}
