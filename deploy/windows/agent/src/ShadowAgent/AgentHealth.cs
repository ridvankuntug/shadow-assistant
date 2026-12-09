using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace ShadowAgent;

/// <summary>
/// <c>agent\health.json</c> (docs/13 §6.4 step 4): written once the service's own start-up checks
/// passed (configuration and token usable, pipe started), whether or not the Pi answers, so the
/// updater's health check sees the new release start and a Pi outage never causes a rollback.
/// Content: <c>{"version":"&lt;version&gt;","started":true,"time":"&lt;UTC ISO 8601&gt;"}</c>.
/// </summary>
/// <remarks>
/// Written in place, not by a temporary file and a rename: the service may only modify this one
/// file (§8.3; it cannot create or delete files in <c>agent\</c>, which holds the token), so the
/// installer creates it with that ACL. The write holds the file exclusively (no sharing) while
/// it truncates and writes, so a reader (the updater, which retries) never sees half a file; it
/// either cannot open it for a moment or reads all of it. A missing file is created when the
/// folder allows it (a run by hand with <c>--data-dir</c>); otherwise the service logs it once
/// and carries on: health.json is for the updater, never a reason to stop.
/// </remarks>
public static class AgentHealth
{
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    /// <summary>The file's bytes. Pure.</summary>
    public static byte[] Content(string version, DateTimeOffset at)
    {
        using var buffer = new MemoryStream();
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteString("version", version);
            w.WriteBoolean("started", true);
            w.WriteString("time", at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture));
            w.WriteEndObject();
        }
        buffer.WriteByte((byte)'\n');
        return buffer.ToArray();
    }

    /// <summary>
    /// Writes the file; true when written. A file held by a reader is tried again a few times
    /// (<paramref name="retryDelay"/> apart); any failure is logged and returns false.
    /// </summary>
    public static bool Write(string path, string version, DateTimeOffset at, ILogger log, int attempts = 5, TimeSpan? retryDelay = null)
    {
        var bytes = Content(version, at);
        var delay = retryDelay ?? TimeSpan.FromMilliseconds(200);
        for (var attempt = 1; ; attempt++)
        {
            try
            {
                using var file = new FileStream(path, FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
                file.SetLength(0);
                file.Write(bytes);
                file.Flush(flushToDisk: true);
                return true;
            }
            catch (IOException e) when (attempt < attempts && e is not FileNotFoundException and not DirectoryNotFoundException)
            {
                Thread.Sleep(delay);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                log.LogWarning("health.json not written ({Path}): {Error}; the updater's health check needs it (install-agent.ps1 creates it)", path, e.Message);
                return false;
            }
        }
    }
}
