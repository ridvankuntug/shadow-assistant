using System.Text.Json;

namespace ShadowTray;

/// <summary>
/// Does the ShadowAgent service run whisper-svc and tts-svc itself, without Docker (docs/13 §5.4)? Read from
/// <c>speech\speech-host.json</c> of the installation this tray belongs to, the file the service goes by
/// (<c>SpeechHostSettings</c>); read each time, since install-speech.ps1 changes it while the tray runs.
/// </summary>
/// <param name="file">The setting; null = this tray is not an installed one (<see cref="FileFor"/>): never on.</param>
public sealed class SpeechHostSetting(string? file)
{
    /// <summary>
    /// The setting beside <c>current\</c> or <c>releases\&lt;version&gt;\</c>, the folders an installed tray runs from.
    /// Null for any other folder (a development build, which the service does not accept either).
    /// </summary>
    public static string? FileFor(string trayDirectory)
    {
        var dir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(trayDirectory));
        var parent = Path.GetDirectoryName(dir);
        var root = Named(dir, "current") ? parent : Named(parent, "releases") ? Path.GetDirectoryName(parent) : null;
        return root is null ? null : Path.Combine(root, "speech", "speech-host.json");

        static bool Named(string? path, string name) => string.Equals(Path.GetFileName(path), name, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>Only a literal <c>"enabled": true</c>. A missing or unusable file is off, as it is for the service.</summary>
    public bool On
    {
        get
        {
            try
            {
                if (!File.Exists(file)) return false;
                using var doc = JsonDocument.Parse(File.ReadAllText(file)); // drops a byte order mark
                return doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.TryGetProperty("enabled", out var enabled) && enabled.ValueKind == JsonValueKind.True;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException)
            {
                return false;
            }
        }
    }
}
