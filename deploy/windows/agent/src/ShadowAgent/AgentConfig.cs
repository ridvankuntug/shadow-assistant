using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ShadowAgent;

/// <summary>Where the service keeps its files (docs/13 §7.2).</summary>
public sealed record AgentPaths(string DataRoot)
{
    /// <summary><c>%ProgramData%\ShadowAssistant</c>.</summary>
    public static AgentPaths Default() =>
        new(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "ShadowAssistant"));

    public string AgentDir => Path.Combine(DataRoot, "agent");
    public string SettingsFile => Path.Combine(AgentDir, "agent.json");
    public string TokenFile => Path.Combine(AgentDir, "agent.token");
    /// <summary>Written at start for the updater's health check (docs/13 §6.4, <see cref="AgentHealth"/>).</summary>
    public string HealthFile => Path.Combine(AgentDir, "health.json");
    public string LogDir => Path.Combine(DataRoot, "logs");
}

/// <summary>
/// Contents of <c>agent.json</c> this release uses: the Pi's LAN address and Core port, the
/// optional port of the development Core (T14.7) and the optional speech service addresses (T15.2).
/// </summary>
/// <param name="DevPort">The development Core's port on loopback; null: no development switch.</param>
/// <param name="DevProblem">Why a present <c>dev</c> section was not usable (safe to log); null otherwise.</param>
public sealed record AgentSettings(IPAddress PiHost, int PiPort, int? DevPort = null, string? DevProblem = null)
{
    /// <summary>
    /// Where the speech services answer on this PC, by service name (docs/13 §5.2). Without a
    /// <c>speech</c> section: <see cref="SpeechForwarder.DefaultBases"/>, so an update needs no new setting.
    /// </summary>
    public IReadOnlyDictionary<string, Uri> Speech { get; init; } = SpeechForwarder.DefaultBases;

    /// <summary>Why entries of a present <c>speech</c> section were not usable (safe to log); null otherwise.</summary>
    public string? SpeechProblem { get; init; }

    /// <summary><c>ws://&lt;pi-lan-ip&gt;:&lt;core-port&gt;/agent</c> (docs/13 §1.1).</summary>
    public Uri AgentUri => new($"ws://{PiHost}:{PiPort}/agent");

    /// <summary>
    /// <c>ws://127.0.0.1:&lt;dev-port&gt;/agent</c>: the development Core's <c>/agent</c>, always on
    /// loopback (docs/13 §1.2, §2.3: it accepts only <c>127.0.0.1</c>). Null without a dev port.
    /// </summary>
    public Uri? DevAgentUri => DevPort is { } p ? new Uri($"ws://127.0.0.1:{p}/agent") : null;
}

/// <summary>Result of <see cref="AgentConfigLoader.Load"/>: either both parts or a problem safe to log.</summary>
public sealed record AgentConfigResult(AgentSettings? Settings, AgentToken? Token, string? Problem)
{
    public bool Ok => Problem is null;
}

/// <summary>
/// Reads <c>agent.json</c> and the DPAPI-protected <c>agent.token</c> (docs/13 §7.2, §8.3).
/// Never throws for a missing or bad file: the problem comes back as text that names the
/// file and the rule, never a value from the file.
/// </summary>
public static class AgentConfigLoader
{
    /// <summary>
    /// DPAPI optional entropy, shared with install-agent.ps1. Not a secret (the repo is public):
    /// it only ties the blob to this purpose, so another LocalMachine blob is not accepted as a token.
    /// </summary>
    public static readonly byte[] TokenEntropy = Encoding.UTF8.GetBytes("ShadowAssistant.AgentToken.v1");

    /// <summary>A token file larger than this is not a DPAPI blob of a 4096-character token.</summary>
    private const int MaxTokenFileBytes = 64 * 1024;
    private const int MaxSettingsFileBytes = 64 * 1024;

    public static AgentConfigResult Load(AgentPaths paths)
    {
        var settings = LoadSettings(paths.SettingsFile, out var problem);
        if (settings is null) return new AgentConfigResult(null, null, problem);
        var token = LoadToken(paths.TokenFile, out problem);
        return token is null ? new AgentConfigResult(null, null, problem) : new AgentConfigResult(settings, token, null);
    }

    public static AgentSettings? LoadSettings(string file, out string? problem)
    {
        byte[] bytes;
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists) { problem = $"{file} is missing (run install-agent.ps1)"; return null; }
            if (info.Length > MaxSettingsFileBytes) { problem = $"{file} is larger than {MaxSettingsFileBytes} bytes"; return null; }
            bytes = File.ReadAllBytes(file);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            problem = $"{file} cannot be read ({e.GetType().Name})";
            return null;
        }
        return ParseSettings(bytes, file, out problem);
    }

    /// <summary>
    /// <c>{"pi":{"host":"192.0.2.10","port":8700},"dev":{"port":8710}}</c>. <c>host</c> must be an
    /// IPv4 address: the service connects to the Pi's LAN address, never a name (docs/13 §1.1).
    /// <c>dev</c> is optional (T14.7): only a port, the host is always loopback. A bad <c>dev</c>
    /// section does not make the file unusable (the Pi link matters more than the development
    /// switch); it is reported in <see cref="AgentSettings.DevProblem"/> and the switch stays off.
    /// <c>speech</c> is optional (T15.2): <c>{"whisper-svc":"http://127.0.0.1:8701"}</c> moves a
    /// speech service to another loopback address. A bad entry turns that one service off
    /// (<see cref="AgentSettings.SpeechProblem"/>), never the file. Unknown fields are ignored.
    /// </summary>
    public static AgentSettings? ParseSettings(ReadOnlySpan<byte> json, string file, out string? problem)
    {
        try
        {
            var reader = new Utf8JsonReader(json, new JsonReaderOptions
            {
                CommentHandling = JsonCommentHandling.Skip,
                AllowTrailingCommas = true,
                MaxDepth = 16,
            });
            using var doc = JsonDocument.ParseValue(ref reader);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) { problem = $"{file}: not a JSON object"; return null; }
            if (!root.TryGetProperty("pi", out var pi) || pi.ValueKind != JsonValueKind.Object)
            {
                problem = $"{file}: \"pi\" object is missing";
                return null;
            }
            if (!pi.TryGetProperty("host", out var hostEl) || hostEl.ValueKind != JsonValueKind.String ||
                !IPAddress.TryParse(hostEl.GetString(), out var host) || host.AddressFamily != AddressFamily.InterNetwork ||
                host.Equals(IPAddress.Any) || host.Equals(IPAddress.Broadcast) ||
                // TryParse accepts "1" or "1.2" as IPv4 too; only the dotted-quad form is meant here.
                hostEl.GetString()!.Split('.').Length != 4)
            {
                problem = $"{file}: \"pi.host\" must be the Pi's IPv4 LAN address";
                return null;
            }
            if (!pi.TryGetProperty("port", out var portEl) || portEl.ValueKind != JsonValueKind.Number ||
                !portEl.TryGetInt32(out var port) || port is < 1 or > 65535)
            {
                problem = $"{file}: \"pi.port\" must be an integer 1-65535";
                return null;
            }
            int? devPort = null;
            string? devProblem = null;
            if (root.TryGetProperty("dev", out var dev))
            {
                if (dev.ValueKind == JsonValueKind.Object && dev.TryGetProperty("port", out var devPortEl) &&
                    devPortEl.ValueKind == JsonValueKind.Number && devPortEl.TryGetInt32(out var dp) && dp is >= 1 and <= 65535)
                    devPort = dp;
                else
                    devProblem = $"{file}: \"dev.port\" must be an integer 1-65535; the development switch is off";
            }
            problem = null;
            var speech = ParseSpeech(root, file, out var speechProblem);
            return new AgentSettings(host, port, devPort, devProblem) { Speech = speech, SpeechProblem = speechProblem };
        }
        catch (JsonException)
        {
            // The exception text can quote file content; only the fact is reported.
            problem = $"{file}: not valid JSON";
            return null;
        }
        catch (InvalidOperationException)
        {
            // An escaped lone surrogate ("\uD800") parses, but GetString() throws on it.
            problem = $"{file}: a string is not valid UTF-16";
            return null;
        }
    }

    /// <summary>The defaults with the <c>speech</c> section's addresses over them; an unusable one removes its service.</summary>
    private static IReadOnlyDictionary<string, Uri> ParseSpeech(JsonElement root, string file, out string? problem)
    {
        problem = null;
        if (!root.TryGetProperty("speech", out var speech)) return SpeechForwarder.DefaultBases;
        var bases = new Dictionary<string, Uri>(SpeechForwarder.DefaultBases, StringComparer.Ordinal);
        if (speech.ValueKind != JsonValueKind.Object)
        {
            problem = $"{file}: \"speech\" must be an object; speech forwarding is off";
            return new Dictionary<string, Uri>();
        }
        foreach (var name in SpeechForwarder.DefaultBases.Keys)
        {
            if (!speech.TryGetProperty(name, out var el)) continue;
            if (el.ValueKind == JsonValueKind.String && SpeechForwarder.LoopbackBase(el.GetString()!) is { } uri)
            {
                bases[name] = uri;
                continue;
            }
            bases.Remove(name);
            problem = $"{(problem is null ? "" : problem + "; ")}{file}: \"speech.{name}\" must be http://<loopback-ip>:<port>; {name} is not forwarded";
        }
        return bases;
    }

    public static AgentToken? LoadToken(string file, out string? problem)
    {
        byte[] blob;
        try
        {
            var info = new FileInfo(file);
            if (!info.Exists) { problem = $"{file} is missing (run install-agent.ps1 to store the token)"; return null; }
            if (info.Length == 0 || info.Length > MaxTokenFileBytes) { problem = $"{file} has an unexpected size"; return null; }
            blob = File.ReadAllBytes(file);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            problem = $"{file} cannot be read ({e.GetType().Name})";
            return null;
        }
        return UnprotectToken(blob, file, out problem);
    }

    /// <summary>DPAPI (LocalMachine) decrypt and validate. Every intermediate buffer is cleared.</summary>
    public static AgentToken? UnprotectToken(byte[] blob, string file, out string? problem)
    {
        byte[]? clear = null;
        try
        {
            clear = ProtectedData.Unprotect(blob, TokenEntropy, DataProtectionScope.LocalMachine);
            string text;
            try
            {
                text = new UTF8Encoding(false, throwOnInvalidBytes: true).GetString(clear);
            }
            catch (DecoderFallbackException)
            {
                problem = $"{file}: decrypted token is not UTF-8";
                return null;
            }
            if (!AgentToken.TryCreate(text, out var token, out var why))
            {
                problem = $"{file}: {why}";
                return null;
            }
            problem = null;
            return token;
        }
        catch (CryptographicException)
        {
            problem = $"{file} cannot be decrypted (not written by install-agent.ps1 on this machine)";
            return null;
        }
        finally
        {
            if (clear is not null) Array.Clear(clear);
            Array.Clear(blob);
        }
    }

    /// <summary>The installer's side, for tests: DPAPI LocalMachine with the same entropy.</summary>
    internal static byte[] ProtectToken(string token) =>
        ProtectedData.Protect(Encoding.UTF8.GetBytes(token), TokenEntropy, DataProtectionScope.LocalMachine);
}
