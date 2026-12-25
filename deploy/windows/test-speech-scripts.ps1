<#
.SYNOPSIS
    Tests of speech-common.ps1, install-speech.ps1 and uninstall-speech.ps1. No elevation; everything
    happens in a temporary folder with a fake service and a fake prepared source (no Python, no
    models). Runs on Windows PowerShell 5.1 and PowerShell 7.

.DESCRIPTION
    Exit code 0 when everything passes.
.EXAMPLE
    powershell -NoProfile -File .\test-speech-scripts.ps1
    pwsh -NoProfile -File .\test-speech-scripts.ps1
#>
#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'agent-common.ps1')
. (Join-Path $PSScriptRoot 'speech-common.ps1')

$script:failed = 0
function Test([string] $Name, [scriptblock] $Body) {
    try { & $Body; Write-Output "ok   $Name" }
    catch { $script:failed++; Write-Output "FAIL $Name : $($_.Exception.Message)" }
}
function Assert([bool] $Condition, [string] $What) { if (-not $Condition) { throw $What } }

$installer = Join-Path $PSScriptRoot 'install-speech.ps1'
$uninstaller = Join-Path $PSScriptRoot 'uninstall-speech.ps1'
$agentUninstaller = Join-Path $PSScriptRoot 'uninstall-agent.ps1'
$work = Join-Path ([IO.Path]::GetTempPath()) ('shadow-speech-test-' + [Guid]::NewGuid().ToString('N'))
$source = Join-Path $work 'source'
$python = Join-Path $work 'python-base'
$envFile = Join-Path $work '.env'

function New-File([string] $Path, [string] $Text = 'x') {
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
    [IO.File]::WriteAllText($Path, $Text)
}

function New-Source {
    foreach ($f in @('python.exe', 'pythonw.exe', 'python311.dll', 'python3.dll', 'vcruntime140.dll', 'LICENSE.txt', 'NEWS.txt', 'Tools\t.py',
            'DLLs\_ssl.pyd', 'DLLs\_tkinter.pyd', 'DLLs\tcl86t.dll', 'Lib\os.py', 'Lib\encodings\utf_8.py', 'Lib\test\t.py', 'Lib\tkinter\t.py',
            'Lib\idlelib\t.py', 'Lib\unittest\test\t.py', 'Lib\site-packages\user.py')) { New-File (Join-Path $python $f) }
    foreach ($venv in @('whisper', 'tts')) {
        New-File (Join-Path $source "$venv\pyvenv.cfg") "home = $python`r`ninclude-system-site-packages = false`r`nversion = 3.11.9`r`n"
        foreach ($p in @('fastapi', 'uvicorn', 'pip', 'pip-24.0.dist-info')) { New-File (Join-Path $source "$venv\Lib\site-packages\$p\f.py") }
        New-File (Join-Path $source "$venv\Scripts\python.exe")
    }
    foreach ($p in @('faster_whisper', 'ctranslate2', 'nvidia\cublas\bin', 'nvidia\cudnn\bin')) { New-File (Join-Path $source "whisper\Lib\site-packages\$p\f.dll") }
    foreach ($p in @('piper', 'supertonic', 'onnxruntime')) { New-File (Join-Path $source "tts\Lib\site-packages\$p\f.py") }
    foreach ($f in @('whisper\config.json', 'whisper\model.bin', 'whisper\tokenizer.json', "voices\$SpeechDefaultVoice.onnx",
            "voices\$SpeechDefaultVoice.onnx.json", 'voices\supertonic-3\onnx\m.onnx', 'voices\half.onnx.part')) { New-File (Join-Path $source "models\$f") }
}

# A fresh installation root, and the fake machine: what the scripts asked of it is in $fake.calls.
# (A hashtable, since $script: inside a hook means the script that calls it.)
$fake = @{ calls = New-Object Collections.Generic.List[string]; status = 'Running'; processes = @(); treeProblem = $null }
$platform = @{
    IsElevated    = { $true }
    AclProblem    = { param($Path, $Grants) $null }
    SetFolderAcl  = { param($Path, $Grants) $fake.calls.Add("acl $(Split-Path -Leaf $Path)") }
    SetTreeOwner  = { param($Path) $fake.calls.Add("owner $(Split-Path -Leaf $Path)") }
    TreeProblem   = { param($Path) $fake.calls.Add("check $(Split-Path -Leaf $Path)"); $fake.treeProblem }
    ServiceStatus = { $fake.status }
    StopService   = { $fake.calls.Add('stop'); $fake.status = 'Stopped'; $fake.processes = @() }
    StartService  = { $fake.calls.Add('start'); $fake.status = 'Running' }
    ProcessesIn   = { param($Folder) $fake.processes }
}
function New-Root([switch] $OldService) {
    $root = Join-Path $work ('root-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    $text = 'speech-host.json'
    if ($OldService) { $text = 'an older service' }
    $dll = Join-Path $root 'current\ShadowAgent.dll'
    New-File $dll
    # An odd offset, as a literal can have in an assembly.
    [IO.File]::WriteAllBytes($dll, [byte[]](1) + [Text.Encoding]::Unicode.GetBytes($text))
    $fake.calls.Clear()
    $fake.status = 'Running'
    $fake.processes = @()
    $fake.treeProblem = $null
    return $root
}

# Everything a script writes, or the error it stops with, as text.
function Invoke-Script([string] $Script, [string] $Root, [hashtable] $More = @{}) {
    $arguments = @{ InstallRoot = $Root; DataRoot = (Join-Path $Root 'data'); Platform = $platform } + $More
    $out = try { & $Script @arguments *>&1 | Out-String -Width 4096 } catch { "ERROR: $($_.Exception.Message)" }
    return $out
}
function Install([string] $Root, [hashtable] $More = @{}) {
    $arguments = @{ Source = $source; EnvFile = $envFile }
    foreach ($k in $More.Keys) { $arguments[$k] = $More[$k] }
    return Invoke-Script $installer $Root $arguments
}

$testMode = $env:SHADOW_UPDATE_TEST
$env:SHADOW_UPDATE_TEST = '1'
try {
    New-Source
    [IO.File]::WriteAllText($envFile, "HOME_TOKEN=secret-value`r`nTTS_VOICE=tr_TR-f2-supertonic`r`nWHISPER_IDLE_UNLOAD_MIN=0 # keep it`r`nTTS_VOICES=`r`nWHISPER_MODEL=small`r`n")

    Test 'install: files, setting and ACL are in place; the service is not touched without -Restart' {
        $root = New-Root
        $out = Install $root
        Assert ($out -notmatch 'ERROR') $out
        $speech = Join-Path $root 'speech'
        foreach ($f in @('python\python.exe', 'python\vcruntime140.dll', 'python\LICENSE.txt', 'python\DLLs\_ssl.pyd', 'python\Lib\os.py', 'python\Lib\encodings\utf_8.py',
                'python\Lib\unittest\test\t.py', 'whisper\site-packages\faster_whisper\f.dll', 'whisper\app\whisper_svc\__main__.py', 'tts\site-packages\piper\f.py',
                'tts\app\tts_svc\__main__.py', 'models\whisper\model.bin', 'models\voices\supertonic-3\onnx\m.onnx')) {
            Assert (Test-Path -LiteralPath (Join-Path $speech $f)) "missing $f"
        }
        foreach ($f in @('python\pythonw.exe', 'python\Tools', 'python\DLLs\_tkinter.pyd', 'python\DLLs\tcl86t.dll', 'python\Lib\test', 'python\Lib\tkinter', 'python\Lib\idlelib',
                'python\Lib\site-packages', 'whisper\site-packages\pip', 'tts\site-packages\pip-24.0.dist-info', 'tts\app\tts_svc\__pycache__', 'models\voices\half.onnx.part')) {
            Assert (-not (Test-Path -LiteralPath (Join-Path $speech $f))) "copied $f"
        }
        $raw = [IO.File]::ReadAllBytes((Join-Path $speech 'speech-host.json'))
        Assert ($raw[0] -eq [byte][char]'{') 'byte order mark'
        $setting = [Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json
        Assert ($setting.enabled -eq $true) 'not enabled'
        Assert ((@($setting.env.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ' ') -eq 'TTS_VOICE=tr_TR-f2-supertonic WHISPER_IDLE_UNLOAD_MIN=0') "env: $($setting.env)"
        Assert ($out -notmatch 'secret-value') 'a secret of .env in the output'
        Assert (($fake.calls -join ', ') -eq 'acl speech.new, owner speech.new, check speech.new') ($fake.calls -join ', ')
        Assert ($out -match 'within a minute, no restart needed' -and $out -match 'stop whisper-svc tts-svc') $out
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech.new'))) 'staging left'
    }

    Test 'install -Restart: replaces the files between stop and start' {
        $root = New-Root
        New-File (Join-Path $root 'speech\old.txt')
        New-File (Join-Path $root 'speech.new\left.txt')
        $fake.processes = @(42)
        $out = Install $root @{ Restart = $true }
        Assert ($out -notmatch 'ERROR') $out
        Assert (($fake.calls -join ', ') -eq 'acl speech.new, owner speech.new, check speech.new, stop, start') ($fake.calls -join ', ')
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech\old.txt'))) 'old file kept'
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech\left.txt'))) 'leftover installed'
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech.old'))) 'old folder kept'
    }

    Test 'install: a run interrupted in the middle of the swap gets the old folder back first' {
        $root = New-Root
        New-File (Join-Path $root 'speech.old\old.txt')
        $fake.treeProblem = 'x can be changed by S-1-1-0'
        $out = Install $root
        Assert ($out -match 'ERROR: x can be changed') $out
        Assert (Test-Path -LiteralPath (Join-Path $root 'speech\old.txt')) 'the only complete folder is gone'

        # With both there, speech\ is the complete one: the swap was done, only the cleaning up was not.
        $fake.treeProblem = $null
        New-File (Join-Path $root 'speech.old\older.txt')
        $fake.status = 'Stopped'
        $out = Install $root
        Assert ($out -notmatch 'ERROR|Restored' -and $out -match 'start with it') $out
        Assert (Test-Path -LiteralPath (Join-Path $root 'speech\speech-host.json')) 'not installed'
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech\old.txt'))) 'old file kept'
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech.old'))) 'old folder kept'
    }

    Test 'install: running services without -Restart, and an old service, are refused with nothing changed' {
        $root = New-Root
        $fake.processes = @(42)
        $out = Install $root
        Assert ($out -match 'ERROR: .*add -Restart') $out
        $out = Install (New-Root -OldService) @{ Restart = $true }
        Assert ($out -match 'ERROR: .*cannot run the speech services') $out
        Assert ($fake.calls.Count -eq 0) ($fake.calls -join ', ')
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech'))) 'installed'
    }

    Test 'install: a tree someone else can write is not installed; the old one stays' {
        $root = New-Root
        New-File (Join-Path $root 'speech\old.txt')
        $fake.treeProblem = 'x can be changed by S-1-1-0'
        $out = Install $root @{ Restart = $true }
        Assert ($out -match 'ERROR: x can be changed') $out
        Assert (Test-Path -LiteralPath (Join-Path $root 'speech\old.txt')) 'old folder gone'
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech.new'))) 'staging left'
        Assert ($fake.calls -notcontains 'stop') 'service stopped'
    }

    Test 'install: files in use bring the old folder back and the service up' {
        $root = New-Root
        New-File (Join-Path $root 'speech\old.txt')
        $held = [IO.File]::Open((Join-Path $root 'speech\old.txt'), 'Open', 'Read', 'None')
        try { $out = Install $root @{ Restart = $true } } finally { $held.Dispose() }
        Assert ($out -match 'ERROR') $out
        Assert (Test-Path -LiteralPath (Join-Path $root 'speech\old.txt')) 'old folder gone'
        Assert ($fake.calls[$fake.calls.Count - 1] -eq 'start') ($fake.calls -join ', ')
    }

    Test 'install: waits for no update, a running one is refused' {
        $root = New-Root
        New-File (Join-Path $root 'data\updater\lock')
        $held = [IO.File]::Open((Join-Path $root 'data\updater\lock'), 'Open', 'ReadWrite', 'None')
        try { $out = Install $root } finally { $held.Dispose() }
        Assert ($out -match 'ERROR: A PC update is running') $out
        Assert ((Install $root) -notmatch 'ERROR') 'refused with a free lock'
    }

    Test 'install -WhatIf: a plan and no change' {
        $root = New-Root
        $out = Install $root @{ WhatIf = $true }
        Assert ($out -match 'Would copy' -and $out -match 'nothing is changed') $out
        Assert ($fake.calls.Count -eq 0) ($fake.calls -join ', ')
        Assert (@(Get-ChildItem -LiteralPath $root).Count -eq 1) 'something was written'
    }

    Test 'source: missing packages and voices are named; a link is refused' {
        $gone = Join-Path $source 'whisper\Lib\site-packages\ctranslate2'
        [IO.Directory]::Move($gone, "$gone-x")
        try { $out = Install (New-Root) } finally { [IO.Directory]::Move("$gone-x", $gone) }
        Assert ($out -match 'ERROR: Not complete' -and $out -match 'site-packages\\ctranslate2') $out
        [IO.File]::WriteAllText((Join-Path $work 'other.env'), 'TTS_VOICE="tr_TR-none-medium"')
        $out = Install (New-Root) @{ EnvFile = (Join-Path $work 'other.env') }
        Assert ($out -match 'tr_TR-none-medium\.onnx') $out
        $link = Join-Path $source 'models\voices\link'
        New-Item -ItemType Junction -Path $link -Target $python | Out-Null
        try { $out = Install (New-Root) } finally { [IO.Directory]::Delete($link, $false) }
        Assert ($out -match 'ERROR: .*link is a link or junction') $out
    }

    Test 'the setting names are the ones the service accepts' {
        $code = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'agent\src\ShadowAgent\SpeechHostConfig.cs'))
        $block = [regex]::Match($code, '(?s)AllowedEnv =.*?\};').Value
        $names = @([regex]::Matches($block, '"([A-Z_]+)"') | ForEach-Object { $_.Groups[1].Value })
        Assert ((($names | Sort-Object) -join ' ') -eq (($SpeechEnvNames | Sort-Object) -join ' ')) "service: $names"
    }

    Test 'tree check: a folder users can change is refused' {
        # Elevated (CI) the owner is Administrators, so the entry for Users is what counts there.
        $dir = Join-Path $source 'tts'
        $acl = Get-Acl -LiteralPath $dir
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($UsersSid), 'Modify', 'Allow'))
        Set-Acl -LiteralPath $dir -AclObject $acl
        Assert ((Get-SpeechTreeProblem $dir) -match 'is owned by|can be changed by') 'a user folder accepted'
    }

    Test 'uninstall: running services need -Restart, but are not started again' {
        $root = New-Root
        [void](Install $root)
        $fake.processes = @(42)
        $out = Invoke-Script $uninstaller $root
        Assert ($out -match 'ERROR: .*starts nothing more.*again with -Restart') $out
        Assert (([IO.File]::ReadAllText((Join-Path $root 'speech\speech-host.json')) | ConvertFrom-Json).enabled -eq $false) 'still on'
        $fake.calls.Clear()
        $out = Invoke-Script $uninstaller $root @{ Restart = $true }
        Assert ($out -notmatch 'ERROR' -and $out -match 'up -d whisper-svc tts-svc') $out
        Assert (-not (Test-Path -LiteralPath (Join-Path $root 'speech'))) 'not removed'
        Assert (($fake.calls -join ', ') -eq 'stop, start') ($fake.calls -join ', ')
        Assert ((Invoke-Script $uninstaller $root) -match 'nothing to remove') 'second run'
    }

    Test 'uninstall-agent -RemoveFiles -WhatIf: names the speech folder' {
        $root = New-Root
        New-File (Join-Path $root 'speech\speech-host.json')
        $exe = (Get-Process -Id $PID).Path
        $out = & $exe -NoProfile -NonInteractive -File $agentUninstaller -InstallRoot $root -RemoveFiles -WhatIf 2>&1 | Out-String -Width 4096
        Assert ($out -match 'Remove the speech services') $out
        Assert (Test-Path -LiteralPath (Join-Path $root 'speech\speech-host.json')) 'removed in a dry run'
    }

    $env:SHADOW_UPDATE_TEST = ''
    Test 'the test parameters are refused outside the tests' {
        Assert ((Install (New-Root)) -match 'ERROR: .*for the deploy tests only') 'accepted'
    }
}
finally {
    $env:SHADOW_UPDATE_TEST = $testMode
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}

if ($script:failed) { Write-Output "$script:failed test(s) failed"; exit 1 }
Write-Output 'all passed'
