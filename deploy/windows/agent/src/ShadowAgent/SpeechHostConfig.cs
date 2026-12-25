using System.Text.Json;

namespace ShadowAgent;

/// <summary>
/// Where the speech services are installed (docs/13 §5.4), written by install-speech.ps1:
/// <c>&lt;installation root&gt;\speech\</c>, beside <c>releases\</c>, so an update of the service leaves it alone.
/// </summary>
public sealed record SpeechHostPaths(string InstallRoot)
{
    public string SpeechDir => Path.Combine(InstallRoot, "speech");
    /// <summary>The switch. Beside the files it belongs to, not in agent.json: install-agent.ps1 writes that one anew.</summary>
    public string SettingsFile => Path.Combine(SpeechDir, "speech-host.json");
    public string PythonDir => Path.Combine(SpeechDir, "python");
    public string PythonExe => Path.Combine(PythonDir, "python.exe");
    public string WhisperModelDir => Path.Combine(SpeechDir, "models", "whisper");
    public string VoiceDir => Path.Combine(SpeechDir, "models", "voices");

    /// <summary>One service's own folder: <c>app\</c> (its code) and <c>site-packages\</c>.</summary>
    public string ServiceDir(string service) => Path.Combine(SpeechDir, service == SpeechServices.Whisper ? "whisper" : "tts");

    /// <summary>
    /// The installation a service running from <paramref name="serviceDirectory"/> belongs to: the parent of
    /// <c>current</c>. Null for any other folder (a development build), which then hosts nothing.
    /// </summary>
    public static SpeechHostPaths? ForServiceDirectory(string serviceDirectory)
    {
        var dir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(serviceDirectory));
        return string.Equals(Path.GetFileName(dir), "current", StringComparison.OrdinalIgnoreCase) && Path.GetDirectoryName(dir) is { } root
            ? new SpeechHostPaths(root)
            : null;
    }
}

public static class SpeechServices
{
    public const string Whisper = "whisper-svc";
    public const string Tts = "tts-svc";
}

/// <summary>One child process to start: a program, its arguments and its complete environment.</summary>
public sealed record SpeechLaunch(string Service, string FileName, IReadOnlyList<string> Arguments, string WorkingDirectory, IReadOnlyDictionary<string, string> Environment);

/// <summary>Contents of <c>speech-host.json</c>.</summary>
/// <param name="Env">The service settings of docker-compose.yml that apply here too (<see cref="AllowedEnv"/>).</param>
/// <param name="Problem">Why a present file, or a part of it, was not usable (safe to log); null otherwise.</param>
public sealed record SpeechHostSettings(bool Enabled, IReadOnlyDictionary<string, string> Env, string? Problem = null)
{
    private const int MaxFileBytes = 64 * 1024;
    private const int MaxValueChars = 256;

    /// <summary>
    /// The only names the file may set. Paths, addresses and the offline switches are ours
    /// (<see cref="Launch"/>). install-speech.ps1 has the same list.
    /// </summary>
    public static readonly IReadOnlySet<string> AllowedEnv = new HashSet<string>(StringComparer.Ordinal)
    {
        "WHISPER_COMPUTE_TYPE", "WHISPER_BEAM_SIZE", "WHISPER_VAD", "WHISPER_IDLE_UNLOAD_MIN",
        "TTS_VOICE", "TTS_VOICES", "TTS_VOICE_LOAD_WAIT_S", "TTS_SUPERTONIC_THREADS",
    };

    /// <summary>What a child gets from the service's own environment; everything else (PYTHON*, PATH, HOST, ...) is left out.</summary>
    private static readonly string[] PassedOn =
    [
        "SystemRoot", "SystemDrive", "windir", "ComSpec", "COMPUTERNAME", "USERNAME", "USERDOMAIN", "USERPROFILE",
        "APPDATA", "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432",
        "CommonProgramFiles", "TEMP", "TMP", "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
        "PROCESSOR_LEVEL", "PROCESSOR_REVISION",
    ];

    private static SpeechHostSettings Off(string? problem = null) => new(false, new Dictionary<string, string>(), problem);

    /// <summary>Off without a file (the services run in Docker, or not at all) and for a file that is not usable. Never throws for either.</summary>
    public static SpeechHostSettings Load(string file)
    {
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists) return Off();
            if (info.Length > MaxFileBytes) return Off($"{file} is larger than {MaxFileBytes} bytes");
            return Parse(File.ReadAllBytes(file), file);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            return Off($"{file} cannot be read ({e.GetType().Name})");
        }
    }

    /// <summary><c>{"enabled":true,"env":{"TTS_VOICE":"tr_TR-dfki-medium"}}</c>; only a literal <c>true</c> turns it on.</summary>
    public static SpeechHostSettings Parse(byte[] json, string file)
    {
        try
        {
            // A UTF-8 byte order mark (an editor, Windows PowerShell) is not JSON.
            var text = json.AsMemory(json.AsSpan().StartsWith((ReadOnlySpan<byte>)[0xEF, 0xBB, 0xBF]) ? 3 : 0);
            using var doc = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 8 });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return Off($"{file}: not a JSON object");
            if (!root.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                return Off($"{file}: \"enabled\" must be true or false");
            var env = new Dictionary<string, string>(StringComparer.Ordinal);
            string? problem = null;
            if (root.TryGetProperty("env", out var section))
            {
                if (section.ValueKind != JsonValueKind.Object) return Off($"{file}: \"env\" must be an object");
                foreach (var p in section.EnumerateObject())
                {
                    if (AllowedEnv.Contains(p.Name) && p.Value.ValueKind == JsonValueKind.String &&
                        p.Value.GetString() is { Length: <= MaxValueChars } value && !value.Any(char.IsControl))
                        env[p.Name] = value;
                    else
                        problem = $"{file}: an entry of \"env\" is not a known setting with a text value; it is ignored";
                }
            }
            return new SpeechHostSettings(enabled.GetBoolean(), env, problem);
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException)
        {
            // InvalidOperationException: an escaped lone surrogate. The exception text can quote the file.
            return Off($"{file}: not valid JSON");
        }
    }

    /// <summary>
    /// <c>python.exe -m whisper_svc</c> / <c>-m tts_svc</c> on <paramref name="address"/>, with an environment
    /// built from nothing: code is loaded from the checked folders only and nothing is downloaded or written.
    /// </summary>
    public SpeechLaunch Launch(string service, SpeechHostPaths paths, Uri address, Func<string, string?>? getEnv = null)
    {
        getEnv ??= System.Environment.GetEnvironmentVariable;
        var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in PassedOn)
            if (getEnv(name) is { Length: > 0 } value) env[name] = value;
        var windows = getEnv("SystemRoot") ?? @"C:\Windows";
        // The machine's PATH can hold folders users may write to, and DLLs are looked up on it.
        env["PATH"] = $@"{windows}\System32;{windows}";
        foreach (var (name, value) in Env) env[name] = value;

        var dir = paths.ServiceDir(service);
        env["PYTHONPATH"] = $"{Path.Combine(dir, "app")};{Path.Combine(dir, "site-packages")}";
        env["PYTHONUTF8"] = "1";
        env["PYTHONUNBUFFERED"] = "1"; // the last lines before a crash reach the log
        env["PYTHONDONTWRITEBYTECODE"] = "1";
        env["PYTHONNOUSERSITE"] = "1";
        env["PYTHONSAFEPATH"] = "1"; // the working directory is not searched for modules
        env["HF_HUB_OFFLINE"] = "1";
        env["HOST"] = address.IdnHost; // ::1 without brackets
        env["PORT"] = address.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
        string module;
        if (service == SpeechServices.Whisper)
        {
            module = "whisper_svc";
            env["WHISPER_MODEL"] = paths.WhisperModelDir;
            env["WHISPER_DEVICE"] = "cuda";
        }
        else
        {
            module = "tts_svc";
            env["TTS_VOICE_DIR"] = paths.VoiceDir;
            env["TTS_AUTO_DOWNLOAD"] = "0";
        }
        return new SpeechLaunch(service, paths.PythonExe, ["-m", module], dir, env);
    }
}
