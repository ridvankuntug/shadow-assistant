# Shared by install-speech.ps1, uninstall-speech.ps1 and their tests (dot-sourced after
# agent-common.ps1; not run on its own). docs/13 5.4, docs/05 section 8 "Speech services without Docker".

Set-StrictMode -Version Latest

$SpeechPorts = 'whisper-svc 8701, tts-svc 8702'
# The settings of deploy\docker-compose.yml that also apply without Docker. The service accepts
# only these from speech-host.json (SpeechHostSettings.AllowedEnv, the same list).
$SpeechEnvNames = @('WHISPER_COMPUTE_TYPE', 'WHISPER_BEAM_SIZE', 'WHISPER_VAD', 'WHISPER_IDLE_UNLOAD_MIN',
    'TTS_VOICE', 'TTS_VOICES', 'TTS_VOICE_LOAD_WAIT_S', 'TTS_SUPERTONIC_THREADS')
$SpeechDefaultVoice = 'tr_TR-dfki-medium'   # tts_svc/config.py DEFAULT_VOICE

# Everything that reaches the system outside the installation root. Tests replace entries (-Platform).
function Get-SpeechHooks([hashtable] $Platform) {
    $hooks = @{
        IsElevated    = { Test-Elevated }
        AclProblem    = { param([string] $Path, [object[]] $Grants) Get-AclMismatch (Get-Acl -LiteralPath $Path) $Grants }
        SetFolderAcl  = { param([string] $Path, [object[]] $Grants) Set-FolderAcl -Path $Path -Grants $Grants }
        SetTreeOwner  = { param([string] $Path) Invoke-NativeChecked -FilePath 'icacls.exe' -Arguments @($Path, '/setowner', "*$AdminsSid", '/T', '/Q') -Target $Path }
        TreeProblem   = { param([string] $Path) Get-SpeechTreeProblem $Path }
        ServiceStatus = { $s = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue; if ($s) { [string]$s.Status } else { $null } }
        StopService   = { Stop-Service -Name $ServiceName; (Get-Service -Name $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30)) }
        StartService  = { Start-Service -Name $ServiceName }
        ProcessesIn   = { param([string] $Folder) Get-SpeechProcessesIn $Folder }
    }
    if ($Platform) {
        foreach ($k in $Platform.Keys) {
            if (-not $hooks.ContainsKey($k)) { throw "unknown -Platform entry '$k'" }
            $hooks[$k] = $Platform[$k]
        }
    }
    return $hooks
}

# A symbolic link or junction. Not the ReparsePoint attribute alone: OneDrive sets it on ordinary files.
function Test-SpeechLink($Item) {
    if (-not ($Item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return $false }
    return @('Junction', 'SymbolicLink') -contains (Get-Item -LiteralPath $Item.FullName -Force).LinkType
}

# Copies the files under $From into $To and returns @{ Files; Bytes }. $Skip: names (wildcards)
# left out directly under $From; $SkipAnywhere: at every level. A link is refused, not followed.
# File by file and not Copy-Item, so what is left out is never written and every size is compared.
# With -CountOnly nothing is written.
function Copy-SpeechTree([string] $From, [string] $To, [string[]] $Skip = @(), [string[]] $SkipAnywhere = @(), [switch] $CountOnly) {
    $sum = @{ Files = 0; Bytes = [long]0 }
    $root = [IO.DirectoryInfo][IO.Path]::GetFullPath($From).TrimEnd('\')
    $pending = New-Object Collections.Generic.Queue[object]
    $pending.Enqueue(@($root, $To, $true))
    while ($pending.Count) {
        $dir, $target, $isTop = $pending.Dequeue()
        if (-not $CountOnly) { [void][IO.Directory]::CreateDirectory($target) }
        foreach ($item in $dir.GetFileSystemInfos()) {
            $patterns = $SkipAnywhere
            if ($isTop) { $patterns = @($Skip) + @($SkipAnywhere) }
            if (@($patterns | Where-Object { $item.Name -like $_ }).Count) { continue }
            if (Test-SpeechLink $item) { throw "$($item.FullName) is a link or junction; refusing to copy it." }
            $path = Join-Path $target $item.Name
            if ($item -is [IO.DirectoryInfo]) { $pending.Enqueue(@($item, $path, $false)); continue }
            if (-not $CountOnly) {
                [IO.File]::Copy($item.FullName, $path, $false)
                $length = ([IO.FileInfo]$path).Length
                if ($length -ne $item.Length) { throw "$path was not copied completely ($length of $($item.Length) bytes)." }
            }
            $sum.Files++
            $sum.Bytes += $item.Length
        }
    }
    return $sum
}

# The Python installation a venv was made from, read from its pyvenv.cfg: @{ Home; Version }.
function Get-VenvBase([string] $Venv) {
    $cfg = Join-Path $Venv 'pyvenv.cfg'
    if (-not (Test-Path -LiteralPath $cfg -PathType Leaf)) { throw "$Venv is not a Python venv (no pyvenv.cfg)." }
    $values = @{}
    foreach ($line in [IO.File]::ReadAllLines($cfg)) {
        $i = $line.IndexOf('=')
        if ($i -gt 0) { $values[$line.Substring(0, $i).Trim()] = $line.Substring($i + 1).Trim() }
    }
    if (-not $values['home'] -or $values['version'] -notmatch '^3\.11\.\d+$') { throw "$cfg does not name a Python 3.11 installation (home, version)." }
    return @{ Home = $values['home'].TrimEnd('\'); Version = $values['version'] }
}

# Checks the prepared source folder and returns @{ Python = <version>; Parts = <what goes where> }.
# Reads only; throws with everything that is missing.
function Get-SpeechPlan([string] $Source, [string] $ServicesRoot, [Collections.IDictionary] $Settings) {
    $whisper = Join-Path $Source 'whisper'
    $tts = Join-Path $Source 'tts'
    $base = Get-VenvBase $whisper
    $other = Get-VenvBase $tts
    if ($other.Home -ne $base.Home -or $other.Version -ne $base.Version) { throw "The two venvs are made from different Python installations ($($base.Version) in $($base.Home), $($other.Version) in $($other.Home))." }

    $voices = @($SpeechDefaultVoice)   # tts-svc always loads one Piper voice
    if ($Settings['TTS_VOICE']) { $voices = @($Settings['TTS_VOICE']) }
    if ($voices[0] -like '*-supertonic') { $voices += $SpeechDefaultVoice }
    if ($Settings['TTS_VOICES']) { $voices += @($Settings['TTS_VOICES'] -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
    $needed = @('python.exe', 'python311.dll', 'python3.dll', 'vcruntime140.dll', 'DLLs', 'Lib\encodings' | ForEach-Object { Join-Path $base.Home $_ })
    $needed += @('faster_whisper', 'ctranslate2', 'fastapi', 'uvicorn', 'nvidia\cublas\bin', 'nvidia\cudnn\bin' | ForEach-Object { Join-Path $whisper "Lib\site-packages\$_" })
    $needed += @('piper', 'supertonic', 'onnxruntime', 'fastapi', 'uvicorn' | ForEach-Object { Join-Path $tts "Lib\site-packages\$_" })
    $needed += @('config.json', 'model.bin', 'tokenizer.json' | ForEach-Object { Join-Path $Source "models\whisper\$_" })
    foreach ($voice in ($voices | Select-Object -Unique)) {
        if ($voice -like '*-supertonic') { $needed += Join-Path $Source 'models\voices\supertonic-3' }
        else { $needed += @("$voice.onnx", "$voice.onnx.json" | ForEach-Object { Join-Path $Source "models\voices\$_" }) }
    }
    $needed += @('whisper-svc\whisper_svc\__main__.py', 'tts-svc\tts_svc\__main__.py' | ForEach-Object { Join-Path $ServicesRoot $_ })
    $missing = @($needed | Where-Object { -not (Test-Path -LiteralPath $_) })
    if ($missing.Count) { throw "Not complete, nothing is installed. Missing:`n  $($missing -join "`n  ")" }

    # The caches of the packages are copied (nothing can write them later, and compiling at every
    # start is slow); the services' own few files are compiled at each start.
    $noPip = @('pip', 'pip-*.dist-info')
    $parts = @(
        @{ From = $base.Home; To = 'python'; Skip = @('Lib', 'DLLs', 'Doc', 'include', 'libs', 'Scripts', 'share', 'tcl', 'Tools', 'NEWS.txt', 'pythonw.exe') }
        @{ From = Join-Path $base.Home 'DLLs'; To = 'python\DLLs'; Skip = @('_tkinter.pyd', 'tcl*.dll', 'tk*.dll', '_test*.pyd', '_ctypes_test.pyd') }
        @{ From = Join-Path $base.Home 'Lib'; To = 'python\Lib'; Skip = @('site-packages', 'test', 'tkinter', 'idlelib', 'turtledemo', 'ensurepip', 'lib2to3') }
        @{ From = Join-Path $whisper 'Lib\site-packages'; To = 'whisper\site-packages'; Skip = $noPip }
        @{ From = Join-Path $tts 'Lib\site-packages'; To = 'tts\site-packages'; Skip = $noPip }
        @{ From = Join-Path $ServicesRoot 'whisper-svc\whisper_svc'; To = 'whisper\app\whisper_svc'; Skip = @('__pycache__') }
        @{ From = Join-Path $ServicesRoot 'tts-svc\tts_svc'; To = 'tts\app\tts_svc'; Skip = @('__pycache__') }
        @{ From = Join-Path $Source 'models\whisper'; To = 'models\whisper'; Skip = @() }
        @{ From = Join-Path $Source 'models\voices'; To = 'models\voices'; Skip = @('*.part') }
    )
    return @{ Python = $base.Version; Parts = $parts }
}

# The $SpeechEnvNames set in a compose .env file, in order. No other line is looked at (the file
# also holds secrets). An empty value means the default, as in docker-compose.yml.
function Get-SpeechEnvSettings([string] $EnvFile) {
    $found = [ordered]@{}
    if (-not $EnvFile -or -not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { return $found }
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
        # -cnotmatch: ignoring case, [A-Z] does not match "I" on a Turkish Windows PowerShell 5.1.
        if ($line -cnotmatch '^\s*([A-Z_]+)\s*=(.*)$' -or $SpeechEnvNames -cnotcontains $Matches[1]) { continue }
        $name = $Matches[1]
        $value = $Matches[2].Trim()
        if ($value -match '^"([^"]*)"' -or $value -match "^'([^']*)'") { $value = $Matches[1] }
        else { $value = ($value -replace '(^|\s)#.*$', '').Trim() }
        if ($value.Length -gt 256 -or $value -match '[\x00-\x1f]') { throw "$name in $EnvFile is not usable." }
        $found.Remove($name)
        if ($value) { $found[$name] = $value }
    }
    return $found
}

# speech-host.json (UTF-8 without a byte order mark).
function Write-SpeechSetting([string] $SpeechDir, [bool] $Enabled, [Collections.IDictionary] $Settings) {
    $json = [ordered]@{ enabled = $Enabled; env = $Settings } | ConvertTo-Json
    Write-FileAtomic (Join-Path $SpeechDir 'speech-host.json') ([Text.UTF8Encoding]::new($false).GetBytes($json))
}

# Why a file or folder under (or at) $Path could be changed by someone other than Administrators
# and SYSTEM, or $null. The service checks the same before every start (SpeechFolderCheck.cs).
function Get-SpeechTreeProblem([string] $Path) {
    $unsafe = 0x2 -bor 0x4 -bor 0x10 -bor 0x100 -bor 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000
    $trusted = @($AdminsSid, $SystemSid)
    $sidType = [Security.Principal.SecurityIdentifier]
    foreach ($item in @(Get-Item -LiteralPath $Path -Force) + @(Get-ChildItem -LiteralPath $Path -Recurse -Force)) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($item.FullName) is a link or junction" }
        $acl = Get-Acl -LiteralPath $item.FullName
        $owner = $acl.GetOwner($sidType)
        if ($null -eq $owner -or $trusted -notcontains $owner.Value) { return "$($item.FullName) is owned by $owner" }
        foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
            if ($rule.AccessControlType -ne 'Allow' -or $trusted -contains $rule.IdentityReference.Value) { continue }
            if ([int]$rule.FileSystemRights -band $unsafe) { return "$($item.FullName) can be changed by $($rule.IdentityReference.Value)" }
        }
    }
    return $null
}

# Ids of the Python processes that run from $Folder (their files cannot be moved or deleted).
function Get-SpeechProcessesIn([string] $Folder) {
    $prefix = [IO.Path]::GetFullPath($Folder).TrimEnd('\') + '\'
    foreach ($p in @(Get-Process -Name 'python' -ErrorAction SilentlyContinue)) {
        $path = $null
        try { $path = $p.Path } catch { $path = $null }
        if ($path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { $p.Id }
    }
}

# Does the installed service know the speech host? Its file name is a string literal in the
# assembly (UTF-16, at an even or odd offset). An older service would ignore the folder without a word.
function Test-SpeechHostSupport([string] $AgentDll) {
    if (-not (Test-Path -LiteralPath $AgentDll -PathType Leaf)) { return $false }
    $bytes = [IO.File]::ReadAllBytes($AgentDll)
    foreach ($offset in 0, 1) {
        if ([Text.Encoding]::Unicode.GetString($bytes, $offset, $bytes.Length - $offset).Contains('speech-host.json')) { return $true }
    }
    return $false
}

# Holds the PC updater's lock, so an update does not stop or start the service meanwhile.
# $null when there is no updater on this PC. The caller disposes it.
function Lock-SpeechUpdater([string] $DataRoot) {
    $state = Join-Path $DataRoot 'updater'
    if (-not (Test-Path -LiteralPath $state -PathType Container)) { return $null }
    try { return [IO.File]::Open((Join-Path $state 'lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
    catch [IO.IOException] { throw 'A PC update is running (the updater holds its lock); run this again in a few minutes. Nothing is changed.' }
}
