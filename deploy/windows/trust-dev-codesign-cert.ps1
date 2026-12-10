<#
.SYNOPSIS
    Makes this PC trust the development code signing certificate of the PC executables
    (T12.7, docs/05 section 8 "Development code signing (T12.7e)"), or (-Remove) stops it.

.DESCRIPTION
    Reads the public certificate deploy\windows\pc-codesign-dev.cer (next to this script),
    checks that it is a code signing certificate (Code Signing in its enhanced key usage) and
    not a certification authority, and adds it to the LocalMachine stores Root (Trusted Root
    Certification Authorities) and TrustedPublisher (Trusted Publishers). -Remove takes it out
    of both. Shows the thumbprint. Must run elevated.

    Its private key is the CI secret PC_CODESIGN_PFX: whoever has that key can sign code this
    PC then trusts. Only code signing; nothing else (TLS, other certificates) is trusted
    through it.

.PARAMETER Remove
    Remove the certificate from both stores instead.

.EXAMPLE
    .\trust-dev-codesign-cert.ps1
.EXAMPLE
    .\trust-dev-codesign-cert.ps1 -Remove
#>
#Requires -Version 5.1
[CmdletBinding()]
param(
    [switch] $Remove
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$cerPath = Join-Path $PSScriptRoot 'pc-codesign-dev.cer'
$codeSigningOid = '1.3.6.1.5.5.7.3.3'
$storeNames = @('Root', 'TrustedPublisher')

$principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell (Run as administrator).'
}
if (-not (Test-Path -LiteralPath $cerPath -PathType Leaf)) {
    throw "$cerPath is missing: create it first with new-dev-codesign-cert.ps1 (docs/05 section 8)."
}

$cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($cerPath)
if ($cert.HasPrivateKey) { throw "$cerPath holds a private key; it must be the public certificate only." }
$eku = @($cert.Extensions | Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] })
$usages = @($eku | ForEach-Object { $_.EnhancedKeyUsages } | ForEach-Object { $_.Value })
if ($eku.Count -ne 1 -or $usages.Count -ne 1 -or $usages[0] -ne $codeSigningOid) {
    throw "$cerPath is not a code signing only certificate (enhanced key usage: $($usages -join ', '))."
}
$basic = @($cert.Extensions | Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] })
if ($basic | Where-Object { $_.CertificateAuthority }) { throw "$cerPath is a certification authority certificate; refusing." }

Write-Output "Certificate: $($cert.Subject)"
Write-Output "Thumbprint : $($cert.Thumbprint)"
Write-Output "Valid      : $($cert.NotBefore.ToString('yyyy-MM-dd')) to $($cert.NotAfter.ToString('yyyy-MM-dd'))"

foreach ($name in $storeNames) {
    $store = [Security.Cryptography.X509Certificates.X509Store]::new($name, 'LocalMachine')
    $store.Open('ReadWrite')
    try {
        $found = $store.Certificates.Find('FindByThumbprint', $cert.Thumbprint, $false)
        if ($Remove) {
            if ($found.Count) { $store.Remove($cert); Write-Output "Removed from LocalMachine\$name." }
            else { Write-Output "Not in LocalMachine\$name." }
        }
        elseif ($found.Count) { Write-Output "Already in LocalMachine\$name." }
        else { $store.Add($cert); Write-Output "Added to LocalMachine\$name." }
    }
    finally { $store.Close() }
}
