# Shared by install-agent.ps1 and uninstall-agent.ps1 (dot-sourced; not run on its own).
# Every function that changes the system honours -WhatIf through ShouldProcess.

Set-StrictMode -Version Latest

$ServiceName = 'ShadowAgent'
# The logon account (docs/13 8.2). Not the virtual account NT SERVICE\ShadowAgent: Windows gives a
# virtual account no "query information" permission on the console session, so
# WTSQuerySessionInformation failed with "Access is denied" and the console user stayed unknown
# (T14.8). The per-service SID below is still in the token (sc sidtype restricted) and is what
# every ACL, the LSA right and the pipe are given; LocalService itself gets nothing from here.
$ServiceAccount = 'NT AUTHORITY\LocalService'
$ServiceSidName = "NT SERVICE\$ServiceName"
$DisplayName = 'Shadow Assistant PC agent'
# Built-in principals by SID: names are localised on non-English Windows.
$AdminsSid = 'S-1-5-32-544'
$SystemSid = 'S-1-5-18'
$UsersSid = 'S-1-5-32-545'
# Shared with the service (AgentConfigLoader.TokenEntropy). Not a secret: it ties the blob to its purpose.
$TokenEntropy = [Text.Encoding]::UTF8.GetBytes('ShadowAssistant.AgentToken.v1')
$TokenMinLength = 32
$TokenMaxLength = 4096
$EventSourceKey = "HKLM:\SYSTEM\CurrentControlSet\Services\EventLog\Application\$ServiceName"
# The PC updater's scheduled task (docs/13 6.4): registered by install-pc.ps1, removed by
# uninstall-agent.ps1.
$UpdaterTaskName = 'Shadow Assistant PC update'
$UpdaterTaskPath = '\ShadowAssistant\'

function Test-Elevated {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    return ([Security.Principal.WindowsPrincipal]::new($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Test-Ipv4Address([string] $Text) {
    $ip = $null
    return $Text -match '^\d{1,3}(\.\d{1,3}){3}$' -and [Net.IPAddress]::TryParse($Text, [ref] $ip) -and
        $ip.AddressFamily -eq [Net.Sockets.AddressFamily]::InterNetwork -and $Text -ne '0.0.0.0' -and $Text -ne '255.255.255.255'
}

# The per-service SID (S-1-5-80-<SHA-1 of the upper-case service name>), the same value
# `sc showsid ShadowAgent` prints. Computed, so ACLs can be set before the service exists.
function Get-ServiceSid([string] $Name) {
    $sha = [Security.Cryptography.SHA1]::Create()
    try { $hash = $sha.ComputeHash([Text.Encoding]::Unicode.GetBytes($Name.ToUpperInvariant())) }
    finally { $sha.Dispose() }
    $parts = 0..4 | ForEach-Object { [BitConverter]::ToUInt32($hash, $_ * 4) }
    return 'S-1-5-80-' + ($parts -join '-')
}

# One argument quoted by the MSVCRT rules (what sc.exe and icacls parse). Built by hand so an
# argument holding quotes (binPath= "\"C:\Program Files\...\"") reaches sc.exe the same way on
# Windows PowerShell 5.1 and PowerShell 7.
function ConvertTo-NativeArgument([string] $Arg) {
    if ($Arg -ne '' -and $Arg -notmatch '[\s"]') { return $Arg }
    $sb = [Text.StringBuilder]::new('"')
    $bs = [char]'\'
    $slashes = 0
    foreach ($c in $Arg.ToCharArray()) {
        if ($c -eq $bs) { $slashes++; continue }
        if ($c -eq '"') { [void]$sb.Append($bs, 2 * $slashes + 1); $slashes = 0; [void]$sb.Append('"'); continue }
        if ($slashes) { [void]$sb.Append($bs, $slashes); $slashes = 0 }
        [void]$sb.Append($c)
    }
    if ($slashes) { [void]$sb.Append($bs, 2 * $slashes) }
    return $sb.Append('"').ToString()
}

function Invoke-NativeChecked {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string] $FilePath, [string[]] $Arguments, [string] $Target, [int[]] $OkExitCodes = @(0))
    $line = ($Arguments | ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' '
    if (-not $PSCmdlet.ShouldProcess($Target, "$FilePath $line")) { return }
    $psi = [Diagnostics.ProcessStartInfo]::new((Join-Path $env:SystemRoot "System32\$FilePath"), $line)
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEnd() + $p.StandardError.ReadToEnd()
    $p.WaitForExit()
    if ($OkExitCodes -notcontains $p.ExitCode) {
        throw "$FilePath $line failed (exit $($p.ExitCode)): $($out.Trim())"
    }
}

function Invoke-Sc {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string[]] $Arguments, [int[]] $OkExitCodes = @(0))
    Invoke-NativeChecked -FilePath 'sc.exe' -Arguments $Arguments -Target $ServiceName -OkExitCodes $OkExitCodes
}

# ACLs (docs/13 8.3). The DPAPI blob is LocalMachine scope with a public entropy, so the DACL of
# agent.token is the only thing between another local account and the token: a DACL is never
# edited here, it is built from nothing and written whole. "icacls /inheritance:r /grant:r"
# was not enough: it keeps explicit ACEs of principals that are not named in the command.

# One allow entry. -ThisFolderOnly: no inheritance to children (folders only; a file never
# inherits anything to anyone).
function New-AclGrant([string] $Sid, [Security.AccessControl.FileSystemRights] $Rights, [switch] $ThisFolderOnly) {
    return [pscustomobject]@{ Sid = $Sid; Rights = $Rights; Inherit = -not $ThisFolderOnly }
}

function Format-AclGrants([object[]] $Grants) {
    return ($Grants | ForEach-Object { "$($_.Sid):$($_.Rights)$(if (-not $_.Inherit) { ' (this folder only)' })" }) -join '; '
}

# The complete security descriptor for $Path: owner Administrators, DACL protected (nothing
# inherited from the parent) and holding exactly $Grants. Pure; nothing is written.
function New-ExactAcl([object[]] $Grants, [switch] $Directory) {
    $acl = if ($Directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($AdminsSid))
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($g in $Grants) {
        $inherit = if ($Directory -and $g.Inherit) { 'ContainerInherit, ObjectInherit' } else { 'None' }
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
            [Security.Principal.SecurityIdentifier]::new($g.Sid), $g.Rights, $inherit, 'None', 'Allow'))
    }
    return $acl
}

# Why $Acl is not exactly $Grants, or $null when it is. Pure. Exact means: owner, protection,
# and per granted SID exactly one allow entry whose rights equal the grant (no more, no fewer)
# and whose inheritance and propagation flags are what New-ExactAcl writes for it (folder:
# ContainerInherit+ObjectInherit, or None for -ThisFolderOnly; file: None; propagation None).
# Whether the ACL is a folder's is read from its type (DirectorySecurity), as Get-Acl returns it.
function Get-AclMismatch($Acl, [object[]] $Grants) {
    $owner = $Acl.GetOwner([Security.Principal.SecurityIdentifier])
    if ($null -eq $owner -or @($AdminsSid, $SystemSid) -notcontains $owner.Value) {
        return "owner is $owner, not Administrators or SYSTEM"
    }
    if (-not $Acl.AreAccessRulesProtected) { return 'inheritance from the parent is not disabled' }
    $isDirectory = $Acl -is [Security.AccessControl.DirectorySecurity]
    # SYNCHRONIZE is added by the system to file rights; it grants nothing on its own, so it is
    # left out on both sides.
    $sync = [int][Security.AccessControl.FileSystemRights]::Synchronize
    $seen = @{}
    foreach ($rule in $Acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        $sid = $rule.IdentityReference.Value
        if ($rule.IsInherited) { return "inherited entry for $sid" }
        if ($rule.AccessControlType -ne 'Allow') { return "deny entry for $sid" }
        $grant = @($Grants | Where-Object { $_.Sid -eq $sid })
        if ($grant.Count -eq 0) { return "entry for $sid, which is not in the allow-list" }
        if ($seen.ContainsKey($sid)) { return "more than one entry for $sid" }
        $seen[$sid] = $true
        $have = [int]$rule.FileSystemRights -band -bnot $sync
        $want = [int]$grant[0].Rights -band -bnot $sync
        if ($have -band -bnot $want) { return "entry for $sid has more rights than $($grant[0].Rights) ($($rule.FileSystemRights))" }
        if ($want -band -bnot $have) { return "entry for $sid has fewer rights than $($grant[0].Rights) ($($rule.FileSystemRights))" }
        $inherit = if ($isDirectory -and $grant[0].Inherit) { 'ContainerInherit, ObjectInherit' } else { 'None' }
        if ($rule.InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]$inherit) {
            return "entry for $sid has inheritance flags $($rule.InheritanceFlags), not $inherit"
        }
        if ($rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) {
            return "entry for $sid has propagation flags $($rule.PropagationFlags), not None"
        }
    }
    foreach ($g in $Grants) {
        if (-not $seen.ContainsKey($g.Sid)) { return "no entry for $($g.Sid)" }
    }
    return $null
}

# The 8.3 grants of the installation root (Program Files\ShadowAssistant), inherited by every
# releases\<version>\ folder: install-agent.ps1 writes them, update-pc.ps1 checks them before a
# new release goes in.
function Get-InstallRootGrants([string] $ServiceSid) {
    return @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl),
        (New-AclGrant $UsersSid ReadAndExecute), (New-AclGrant $ServiceSid ReadAndExecute))
}

# The 8.3 grants of the data root (ProgramData\ShadowAssistant): only "list this folder" for the
# service and users; each child sets its own. install-agent.ps1 writes them; install-pc.ps1 too
# when it creates the folder first (for updater\).
function Get-DataRootGrants([string] $ServiceSid) {
    return @((New-AclGrant $AdminsSid FullControl), (New-AclGrant $SystemSid FullControl),
        (New-AclGrant $ServiceSid ReadAndExecute -ThisFolderOnly), (New-AclGrant $UsersSid ReadAndExecute -ThisFolderOnly))
}

# Replaces owner and DACL of $Path with New-ExactAcl, then reads them back and stops the
# install if anything else is there.
function Set-ExactAcl {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string] $Path, [object[]] $Grants, [switch] $Directory)
    if (-not $PSCmdlet.ShouldProcess($Path, "Set owner Administrators and exactly this ACL, nothing inherited: $(Format-AclGrants $Grants)")) { return }
    Set-Acl -LiteralPath $Path -AclObject (New-ExactAcl -Grants $Grants -Directory:$Directory)
    $why = Get-AclMismatch (Get-Acl -LiteralPath $Path) $Grants
    if ($why) { throw "ACL of $Path is not what was set ($why); stopping." }
}

function Set-FolderAcl {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string] $Path, [object[]] $Grants)
    Set-ExactAcl -Path $Path -Grants $Grants -Directory
}

function Set-FileAcl {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param([string] $Path, [object[]] $Grants)
    Set-ExactAcl -Path $Path -Grants $Grants
}

# Removes a directory junction (never its target's contents).
function Remove-Junction([string] $Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "$Path exists and is not a junction; move it away first."
    }
    # Directory.Delete on a reparse point removes the link only.
    [IO.Directory]::Delete($Path, $false)
}

# The service and the tray are copied into one release folder. A relative path both publish
# folders hold (Shadow.Pipe.dll, built from one project for both) must be byte-identical, else
# one copy would silently replace the other's file. Returns why not, or $null. Pure (reads only).
function Get-PublishClash([string] $ServiceDir, [string] $TrayDir) {
    $serviceRoot = [IO.Path]::GetFullPath($ServiceDir).TrimEnd('\') + '\'
    $trayRoot = [IO.Path]::GetFullPath($TrayDir).TrimEnd('\') + '\'
    foreach ($file in Get-ChildItem -LiteralPath $trayRoot -File -Recurse -Force) {
        $relative = $file.FullName.Substring($trayRoot.Length)
        $other = Join-Path $serviceRoot $relative
        if (-not (Test-Path -LiteralPath $other -PathType Leaf)) { continue }
        # Bytes, not Get-FileHash: on Windows PowerShell 5.1 Get-FileHash obeys -WhatIf and returns nothing.
        $a = [IO.File]::ReadAllBytes($other)
        $b = [IO.File]::ReadAllBytes($file.FullName)
        if ($a.Length -ne $b.Length -or [Convert]::ToBase64String($a) -ne [Convert]::ToBase64String($b)) {
            return "$relative differs between the service ($serviceRoot) and the tray ($trayRoot) publish folders."
        }
    }
    return $null
}

# Ids of running ShadowTray processes whose image is under one of $Folders (the tray locks its
# files, so such a folder cannot be deleted). A process whose path cannot be read (another user's,
# without elevation) is counted too: better to stop than to delete half a release.
function Get-TrayProcessesIn([string[]] $Folders) {
    $prefixes = @($Folders | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\') + '\' })
    foreach ($p in @(Get-Process -Name 'ShadowTray' -ErrorAction SilentlyContinue)) {
        $path = $null
        try { $path = $p.Path } catch { $path = $null }
        if (-not $path) { $p.Id; continue }
        foreach ($prefix in $prefixes) {
            if ($path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $p.Id; break }
        }
    }
}

function Write-FileAtomic([string] $Path, [byte[]] $Bytes) {
    $tmp = "$Path.tmp-$([Guid]::NewGuid().ToString('N'))"
    try {
        [IO.File]::WriteAllBytes($tmp, $Bytes)
        Move-Item -LiteralPath $tmp -Destination $Path -Force
    }
    finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    }
}

# The token as UTF-8 bytes, validated like the Core does (32-4096 characters, no control
# characters). Never from a command-line argument and never echoed. -FromPipeline: the first
# of the lines piped into the script ($input there; [Console]::In does not see a PowerShell pipe).
function Read-AgentToken([string] $TokenFile, [object[]] $PipedLines, [switch] $FromPipeline) {
    $text = $null
    if ($TokenFile) {
        $lines = [IO.File]::ReadAllLines([IO.Path]::GetFullPath($TokenFile))
        if ($lines.Length -gt 0) { $text = $lines[0] }
    }
    elseif ($FromPipeline) {
        if (-not $PipedLines -or $PipedLines.Count -eq 0) { throw 'No token was piped in.' }
        # Only text: anything else would be turned into a string that is not the token.
        if ($PipedLines[0] -isnot [string]) { throw 'Pipe the token as text (Get-Content .\token.txt | ...).' }
        $text = $PipedLines[0]
    }
    else {
        $secure = Read-Host -AsSecureString -Prompt 'Agent token (the Pi''s CORE_AGENT_TOKEN; input hidden)'
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $text = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    }
    if ($null -eq $text) { $text = '' }
    $text = $text.Trim()
    if ($text.Length -lt $TokenMinLength) { throw "The token is shorter than $TokenMinLength characters." }
    if ($text.Length -gt $TokenMaxLength) { throw "The token is longer than $TokenMaxLength characters." }
    if ($text -match '[\x00-\x1f\x7f]') { throw 'The token contains control characters.' }
    return [Text.UTF8Encoding]::new($false).GetBytes($text)
}

function Protect-AgentToken([byte[]] $Bytes) {
    if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { Add-Type -AssemblyName System.Security }
    return [Security.Cryptography.ProtectedData]::Protect(
        $Bytes, $TokenEntropy, [Security.Cryptography.DataProtectionScope]::LocalMachine)
}

# LSA account rights (LsaAddAccountRights / LsaRemoveAccountRights): PowerShell has no cmdlet,
# and secedit would rewrite the whole local policy for one right.
function Set-AccountRight([string] $Sid, [string] $Right, [switch] $Grant) {
    if (-not ('ShadowAgentLsa' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public static class ShadowAgentLsa
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LSA_UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

    [StructLayout(LayoutKind.Sequential)]
    private struct LSA_OBJECT_ATTRIBUTES
    {
        public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public int Attributes;
        public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
    }

    [DllImport("advapi32.dll")]
    private static extern uint LsaOpenPolicy(IntPtr systemName, ref LSA_OBJECT_ATTRIBUTES attributes, int access, out IntPtr handle);
    [DllImport("advapi32.dll")]
    private static extern uint LsaAddAccountRights(IntPtr handle, byte[] sid, LSA_UNICODE_STRING[] rights, int count);
    [DllImport("advapi32.dll")]
    private static extern uint LsaRemoveAccountRights(IntPtr handle, byte[] sid, bool allRights, LSA_UNICODE_STRING[] rights, int count);
    [DllImport("advapi32.dll")]
    private static extern uint LsaClose(IntPtr handle);
    [DllImport("advapi32.dll")]
    private static extern int LsaNtStatusToWinError(uint status);

    private const int POLICY_CREATE_ACCOUNT = 0x10;
    private const int POLICY_LOOKUP_NAMES = 0x800;
    private const uint STATUS_OBJECT_NAME_NOT_FOUND = 0xC0000034;

    public static void Set(string sidText, string right, bool grant)
    {
        var sid = new SecurityIdentifier(sidText);
        var sidBytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(sidBytes, 0);
        var attributes = new LSA_OBJECT_ATTRIBUTES();
        attributes.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
        IntPtr policy;
        uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES, out policy);
        if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
        IntPtr buffer = Marshal.StringToHGlobalUni(right);
        try
        {
            var name = new LSA_UNICODE_STRING();
            name.Buffer = buffer;
            name.Length = (ushort)(right.Length * 2);
            name.MaximumLength = (ushort)(right.Length * 2 + 2);
            status = grant
                ? LsaAddAccountRights(policy, sidBytes, new[] { name }, 1)
                : LsaRemoveAccountRights(policy, sidBytes, false, new[] { name }, 1);
            // Removing a right from an account that has none is not an error here.
            if (status != 0 && !(!grant && status == STATUS_OBJECT_NAME_NOT_FOUND))
                throw new Win32Exception(LsaNtStatusToWinError(status));
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
            LsaClose(policy);
        }
    }
}
'@
    }
    [ShadowAgentLsa]::Set($Sid, $Right, [bool]$Grant)
}

# Event log source in the Application log, with the .NET Framework message file that ships
# with Windows (a path that does not change with a PowerShell or .NET update).
function Register-AgentEventSource {
    if (-not (Test-Path -LiteralPath $EventSourceKey)) { New-Item -Path $EventSourceKey -Force | Out-Null }
    $messages = '%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\EventLogMessages.dll'
    New-ItemProperty -Path $EventSourceKey -Name 'EventMessageFile' -PropertyType ExpandString -Value $messages -Force | Out-Null
    New-ItemProperty -Path $EventSourceKey -Name 'TypesSupported' -PropertyType DWord -Value 7 -Force | Out-Null
}

function Unregister-AgentEventSource {
    if (Test-Path -LiteralPath $EventSourceKey) { Remove-Item -LiteralPath $EventSourceKey -Recurse -Force }
}
