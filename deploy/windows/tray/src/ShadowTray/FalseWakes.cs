using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ShadowTray;

/// <summary>
/// The sound that woke Shadow: what came before the detection and the first <see cref="After"/> samples behind it. In
/// memory only; written by <see cref="FalseWakeStore"/> when the user says that it was wrong. The listening thread fills
/// it while the UI thread may read it.
/// </summary>
/// <param name="score">Of the step that completed the detection, 0 to 1.</param>
/// <param name="model">The version of the phrase model.</param>
public sealed class WakeSound(short[] before, double score, string model)
{
    /// <summary>0.5 s.</summary>
    public const int After = WakeListener.Rate / 2;

    private readonly object _gate = new();
    private readonly List<short> _samples = [.. before];
    private readonly int _full = before.Length + After;

    public double Score { get; } = score;
    public string Model { get; } = model;

    /// <summary>Adds what followed the detection.</summary>
    /// <returns>False: it is full.</returns>
    public bool Add(ReadOnlySpan<short> samples)
    {
        lock (_gate)
        {
            foreach (var s in samples[..Math.Min(samples.Length, _full - _samples.Count)]) _samples.Add(s);
            return _samples.Count < _full;
        }
    }

    public byte[] Wav()
    {
        lock (_gate) return WakeListener.Wav(_samples);
    }
}

/// <summary>
/// "Yanlış uyandı" (docs/20 "False wakes"): keeps the sound of wrong wakes as examples for a later training, in
/// <c>%LOCALAPPDATA%\ShadowAssistant\wakeword\false-wakes\</c>: a WAV file and next to it a JSON file with the score and
/// the version of the model. Nothing of it leaves the PC. Only the newest <see cref="Limit"/> stay; other files in the
/// folder are not touched. UI thread only.
/// </summary>
public sealed partial class FalseWakeStore(string folder, Action<string> log, TimeProvider? time = null)
{
    public const int Limit = 300;

    private readonly TimeProvider _time = time ?? TimeProvider.System;

    /// <returns>False when it could not be written; the log has the reason.</returns>
    public bool Save(WakeSound sound)
    {
        ArgumentNullException.ThrowIfNull(sound);
        // UTC, so the names sort by age also when the clocks change.
        var name = "false-wake-" + _time.GetUtcNow().ToString("yyyyMMdd'T'HHmmssfff'Z'", CultureInfo.InvariantCulture);
        var json = Path.Combine(folder, name + ".json");
        if (!TrayStateStore.TryWrite(json, JsonSerializer.Serialize(new { score = Math.Round(sound.Score, 4), model = sound.Model }), log)) return false;
        if (!TrayStateStore.TryWrite(Path.Combine(folder, name + ".wav"), sound.Wav(), log))
        {
            try { File.Delete(json); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            return false;
        }
        log("wake word: a false wake was saved");
        DeleteOldest();
        return true;
    }

    private void DeleteOldest()
    {
        string? problem = null;
        try
        {
            var own = Directory.EnumerateFiles(folder).Where(p => OwnName().IsMatch(Path.GetFileName(p)))
                .GroupBy(p => Path.GetFileNameWithoutExtension(p)).OrderByDescending(g => g.Key, StringComparer.Ordinal);
            foreach (var path in own.Skip(Limit).SelectMany(g => g).ToList())
            {
                // One file that is in use or read-only does not keep the others.
                try { File.Delete(path); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { problem = e.Message; }
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            problem = e.Message;
        }
        if (problem is not null) log($"warning: could not delete the oldest false wakes: {problem}");
    }

    [GeneratedRegex(@"\Afalse-wake-[0-9]{8}T[0-9]{9}Z\.(wav|json)\z")]
    private static partial Regex OwnName();
}
