using System.Security.Cryptography;
using System.Text.Json;

namespace ShadowTray;

/// <summary>What the Core says about its "Hey Shadow" model (<c>hey_shadow.json</c>): the model's own last layer and the window.</summary>
/// <param name="Json">As received, to be kept.</param>
/// <param name="Frames">Embeddings in one window.</param>
public sealed record WakeModelInfo(string Json, WakeHead Head, int Frames)
{
    private const int MaxFrames = 100;

    /// <summary>Null unless it describes a usable model.</summary>
    public static WakeModelInfo? Parse(JsonElement o) =>
        WakeHead.Parse(o) is { } head && head.Sha256.Length == 64
        && o.TryGetProperty("frames", out var f) && f.ValueKind == JsonValueKind.Number && f.TryGetInt32(out var frames) && frames is > 0 and <= MaxFrames
            ? new WakeModelInfo(o.GetRawText(), head, frames)
            : null;
}

/// <summary>A complete model in memory; <see cref="Onnx"/> has the hash that <see cref="Info"/> names.</summary>
public sealed record WakeModelFiles(WakeModelInfo Info, byte[] Onnx)
{
    public const string OnnxName = "hey_shadow.onnx", InfoName = "hey_shadow.json";
    /// <summary>As the Core's limit.</summary>
    public const int MaxOnnxBytes = 4 * 1024 * 1024;

    /// <summary>Reads both files and checks the very bytes that are used later.</summary>
    /// <exception cref="InvalidDataException">They are not a model or do not belong together.</exception>
    public static WakeModelFiles Read(string folder)
    {
        ArgumentNullException.ThrowIfNull(folder);
        WakeModelInfo info;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(folder, InfoName)));
            info = WakeModelInfo.Parse(doc.RootElement) ?? throw new InvalidDataException(InfoName + " does not describe a model");
        }
        catch (JsonException e)
        {
            throw new InvalidDataException(InfoName + " is not JSON", e);
        }
        var onnx = File.ReadAllBytes(Path.Combine(folder, OnnxName));
        if (!Matches(info, onnx)) throw new InvalidDataException(OnnxName + " is not the file that " + InfoName + " names (sha256)");
        return new WakeModelFiles(info, onnx);
    }

    public static bool Matches(WakeModelInfo info, byte[] onnx)
    {
        ArgumentNullException.ThrowIfNull(info);
        return string.Equals(Convert.ToHexString(SHA256.HashData(onnx)), info.Head.Sha256, StringComparison.OrdinalIgnoreCase);
    }
}

/// <summary>Where the mini window's page delivers the Core's model (<see cref="MiniTalk"/>).</summary>
public interface IWakeModels
{
    /// <summary>There is a model to listen with.</summary>
    bool Has { get; }

    /// <summary>The Core's model now; null: it has none. True: send its file (<see cref="Store"/>).</summary>
    bool Offer(WakeModelInfo? info);

    void Store(byte[] onnx);
}

/// <summary>
/// The Core's "Hey Shadow" model as the page last sent it, in <c>%LOCALAPPDATA%\ShadowAssistant\wakeword\</c>, so the tray
/// listens before the page is up. The model is not part of the tray: without one it does not listen, and nothing is
/// wrong. UI thread only; the listening thread reads the folder with <see cref="WakeModelFiles.Read"/>.
/// </summary>
public sealed class WakeModelStore : IWakeModels
{
    private readonly string _folder;
    private readonly Action _changed;
    private readonly Action<string> _log;
    private WakeModelInfo? _current, _offered;

    /// <param name="changed">Another model, or none any more.</param>
    public WakeModelStore(string folder, Action changed, Action<string> log)
    {
        _folder = folder ?? throw new ArgumentNullException(nameof(folder));
        _changed = changed ?? throw new ArgumentNullException(nameof(changed));
        _log = log ?? throw new ArgumentNullException(nameof(log));
        if (!File.Exists(InfoPath)) return;
        try
        {
            _current = WakeModelFiles.Read(folder).Info;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidDataException)
        {
            log($"warning: wake word: the stored model is not used: {e.Message}");
            Delete();
        }
    }

    public bool Has => _current is not null;

    private string InfoPath => Path.Combine(_folder, WakeModelFiles.InfoName);
    private string OnnxPath => Path.Combine(_folder, WakeModelFiles.OnnxName);

    public bool Offer(WakeModelInfo? info)
    {
        _offered = null;
        if (info is not null && _current is not null && string.Equals(info.Head.Sha256, _current.Head.Sha256, StringComparison.OrdinalIgnoreCase))
        {
            // The same network; its description may say something else (version, last layer, threshold).
            if (info.Json != _current.Json && TrayStateStore.TryWrite(InfoPath, info.Json, _log))
            {
                _current = info;
                _changed();
            }
            return false;
        }
        if (_current is not null)
        {
            _current = null;
            Delete();
            _log(info is null ? "wake word: the Core has no model any more" : "wake word: the Core has another model");
            _changed();
        }
        _offered = info;
        return info is not null;
    }

    public void Store(byte[] onnx)
    {
        ArgumentNullException.ThrowIfNull(onnx);
        if (_offered is not { } info) return;
        _offered = null;
        if (!WakeModelFiles.Matches(info, onnx))
        {
            _log("warning: wake word: the model from the Core is not used: its sha256 is another one");
            return;
        }
        // The description last: without it there is no model.
        if (!TrayStateStore.TryWrite(OnnxPath, onnx, _log) || !TrayStateStore.TryWrite(InfoPath, info.Json, _log)) return;
        _current = info;
        _log($"wake word: model {info.Head.Version} received from the Core");
        _changed();
    }

    private void Delete()
    {
        foreach (var path in new[] { InfoPath, OnnxPath })
        {
            try
            {
                File.Delete(path);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                _log($"warning: could not delete {path}: {e.Message}");
            }
        }
    }
}
