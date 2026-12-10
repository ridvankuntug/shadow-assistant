<#
.SYNOPSIS
    Creates the development code signing certificate for the PC executables (T12.7, docs/05
    section 8 "Development code signing (T12.7e)"). Run once, as the normal user (no elevation).

.DESCRIPTION
    1. Asks twice for a password for the PFX (never shown, never written anywhere).
    2. Creates a self-signed certificate "CN=Shadow Assistant Dev Code Signing" (code signing
       only, RSA 3072, SHA-256, valid 5 years) in CurrentUser\My.
    3. Exports it with its private key to <OutDir>\pc-codesign-dev.pfx (password protected)
       and writes <OutDir>\pc-codesign-dev.pfx.base64 (the PFX as base64 text, the form the
       GitHub secret PC_CODESIGN_PFX takes; it is the PFX file's data, still password
       protected).
    4. Writes the public certificate (no private key) to the repository as
       deploy\windows\pc-codesign-dev.cer, to commit.
    5. Removes the certificate and its private key from CurrentUser\My: only the PFX keeps
       the private key.
    6. Shows the thumbprint.

    <OutDir> must be outside this repository (refused otherwise) and must not already hold a
    pc-codesign-dev.pfx (never overwritten; move it away to make a new one). No existing part
    of the path may be a junction or symbolic link. An existing deploy\windows\pc-codesign-dev.cer
    is overwritten only with -Force.

.PARAMETER OutDir
    Where the PFX and its base64 copy go. Default: %USERPROFILE%\.shadow-assistant-signing\pc-codesign.

.EXAMPLE
    .\new-dev-codesign-cert.ps1
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
    [string] $OutDir = (Join-Path $env:USERPROFILE '.shadow-assistant-signing\pc-codesign'),
    # Allows overwriting an existing repository pc-codesign-dev.cer (the PFX is never overwritten).
    [switch] $Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$subject = 'CN=Shadow Assistant Dev Code Signing'
$repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')).TrimEnd('\')
$cerPath = Join-Path $PSScriptRoot 'pc-codesign-dev.cer'
$OutDir = [IO.Path]::GetFullPath($OutDir).TrimEnd('\')
$pfxPath = Join-Path $OutDir 'pc-codesign-dev.pfx'
$base64Path = "$pfxPath.base64"

# The private key never goes into the repository (it is public).
if ($OutDir -eq $repo -or $OutDir.StartsWith("$repo\", [StringComparison]::OrdinalIgnoreCase)) {
    throw "-OutDir $OutDir is inside the repository $repo; choose a folder outside it. Nothing was created."
}
# A textual prefix check is not enough: a junction or symbolic link inside the path can point
# into the repository. Every existing component from the root down must be a plain folder.
for ($probe = $OutDir; $probe; $probe = Split-Path -Parent $probe) {
    if ((Test-Path -LiteralPath $probe) -and ((Get-Item -LiteralPath $probe -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "-OutDir $OutDir passes through $probe, a junction or symbolic link (refused); choose a plain folder path. Nothing was created."
    }
}
foreach ($p in @($pfxPath, $base64Path)) {
    if (Test-Path -LiteralPath $p) { throw "$p exists already; move it away first (it is not overwritten). Nothing was created." }
}
if ((Test-Path -LiteralPath $cerPath) -and -not $Force) {
    throw "$cerPath exists already; use -Force to overwrite the public certificate. Nothing was created."
}

# The plain text of a SecureString, only to compare the two entries; the native copy is zeroed.
function Get-PlainText([Security.SecureString] $Secure) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

$password = Read-Host -AsSecureString 'Password for the PFX'
$again = Read-Host -AsSecureString 'Password again'
$plain1 = Get-PlainText $password
$plain2 = Get-PlainText $again
$same = $plain1 -ceq $plain2
$empty = $plain1.Length -eq 0
$plain1 = $null
$plain2 = $null
if (-not $same) { throw 'The passwords do not match. Nothing was created.' }
if ($empty) { throw 'An empty password is not accepted. Nothing was created.' }

if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }

$cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 `
    -KeyExportPolicy Exportable -CertStoreLocation 'Cert:\CurrentUser\My' `
    -NotAfter (Get-Date).AddYears(5)
try {
    Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $password | Out-Null
    [IO.File]::WriteAllText($base64Path, [Convert]::ToBase64String([IO.File]::ReadAllBytes($pfxPath)))
    Export-Certificate -Cert $cert -FilePath $cerPath -Type CERT | Out-Null
}
finally {
    # Removes the certificate and its private key from CurrentUser\My.
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($cert.Thumbprint)" -DeleteKey
}

Write-Output "Thumbprint : $($cert.Thumbprint)"
Write-Output "Valid until: $($cert.NotAfter.ToString('yyyy-MM-dd'))"
Write-Output "PFX        : $pfxPath (keep it offline; password protected)"
Write-Output "Secret file: $base64Path (for: gh secret set PC_CODESIGN_PFX)"
Write-Output "Public cert: $cerPath (commit this one)"
