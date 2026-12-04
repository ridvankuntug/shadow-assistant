using System.IO.Pipes;
using System.Runtime.Versioning;
using System.Security.Principal;

namespace ShadowAgent;

/// <summary>
/// What the service learns about a connected pipe client before it reads anything from it
/// (docs/13 §8.4). Null fields could not be read; the check treats them as a mismatch.
/// </summary>
/// <param name="ProcessId"><c>GetNamedPipeClientProcessId</c>.</param>
/// <param name="PipeSessionId"><c>GetNamedPipeClientSessionId</c>.</param>
/// <param name="TokenUser">User SID of the client's token, read while impersonating it.</param>
/// <param name="TokenSessionId">Session id of the client's token, read while impersonating it.</param>
public sealed record PipeClientInfo(int? ProcessId, int? PipeSessionId, SecurityIdentifier? TokenUser, int? TokenSessionId)
{
    public override string ToString() =>
        $"pid {ProcessId?.ToString() ?? "?"}, pipe session {PipeSessionId?.ToString() ?? "?"}, " +
        $"token user {TokenUser?.Value ?? "?"}, token session {TokenSessionId?.ToString() ?? "?"}";
}

/// <summary>Reads <see cref="PipeClientInfo"/> from a connected server pipe (an interface so tests can bend single fields).</summary>
public interface IPipePeerInspector
{
    PipeClientInfo Inspect(NamedPipeServerStream pipe);
}

[SupportedOSPlatform("windows")]
public sealed class PipePeerInspector : IPipePeerInspector
{
    public PipeClientInfo Inspect(NamedPipeServerStream pipe)
    {
        var handle = pipe.SafePipeHandle;
        var pid = PipeNative.ClientProcessId(handle);
        var session = PipeNative.ClientSessionId(handle);
        SecurityIdentifier? user = null;
        int? tokenSession = null;
        try
        {
            // ImpersonateNamedPipeClient, then RevertToSelf. The tray connects at identification
            // level: enough to read its token, not enough to act as the user.
            pipe.RunAsClient(() => (user, tokenSession) = PipeNative.ThreadTokenIdentity());
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            // Impersonation refused (access denied, client already gone): user and session stay
            // unknown, so the client is refused.
        }
        return new PipeClientInfo(pid, session, user, tokenSession);
    }
}

/// <summary>Outcome of <see cref="IClientImageCheck.Check"/>; <see cref="Detail"/> goes to the log.</summary>
public readonly record struct ImageCheckResult(bool Ok, string Detail);

/// <summary>Is the client process the installed tray (docs/13 §8.4 step 2)? An interface so tests can fake it.</summary>
public interface IClientImageCheck
{
    ImageCheckResult Check(int processId);
}

/// <summary>
/// The client process's image path, as Windows recorded it when the process was created, must
/// be one of the installed tray paths (compared in NT form, case-insensitive, as strings).
/// </summary>
/// <remarks>
/// <para>
/// Strings, not "the file that path opens now": Windows fixes the image path when the process
/// starts and never updates it, while a user can create and retarget junctions of their own at
/// any time. Reopening the recorded path later could therefore reach a different file than the
/// one running (a user folder retargeted to the installation after the start). The allowed
/// paths are under <c>Program Files</c>, which only administrators can write (§8.3), so a
/// matching recorded path means the process was started from the installed file. A tray
/// recorded under another spelling (8.3 short name, or the <c>current</c> junction if Windows
/// kept that name instead of the <c>releases\&lt;version&gt;\</c> target) is matched by the
/// corresponding entry or refused (fails closed); if <c>releases\</c> cannot be listed, only the
/// tray next to the service is allowed.
/// </para>
/// <para>
/// This is defence in depth, not the boundary: code already running as the console user can
/// inject into the real tray. The boundary is the token check (user and session) and the ACL.
/// </para>
/// The allowed list is read at every check: during an update the junction moves to the new
/// release while the old tray still runs from <c>releases\&lt;old&gt;\</c> until it sees the
/// new <c>pipe_welcome</c> version (docs/13 §6.4 step 6), so every kept release's tray is allowed.
/// All of them are under <c>Program Files</c>, which only administrators can write (§8.3).
/// </remarks>
[SupportedOSPlatform("windows")]
public sealed class InstalledTrayImageCheck(Func<IEnumerable<string>> allowedImages, Func<int, string?>? imageOf = null) : IClientImageCheck
{
    private readonly Func<int, string?> _imageOf = imageOf ?? PipeNative.ProcessImageNtPath;

    public const string TrayExecutable = "ShadowTray.exe";

    /// <summary>
    /// The trays of an installation whose service runs from <paramref name="serviceDirectory"/>:
    /// <c>&lt;dir&gt;\ShadowTray.exe</c> and, when that directory is the <c>current</c> junction
    /// of an installation root, <c>&lt;root&gt;\releases\*\ShadowTray.exe</c>.
    /// </summary>
    public static InstalledTrayImageCheck ForServiceDirectory(string serviceDirectory) =>
        new(() => InstalledTrays(serviceDirectory));

    internal static IEnumerable<string> InstalledTrays(string serviceDirectory)
    {
        var dir = Path.TrimEndingDirectorySeparator(Path.GetFullPath(serviceDirectory));
        yield return Path.Combine(dir, TrayExecutable);
        var root = Path.GetDirectoryName(dir);
        if (root is null || !string.Equals(Path.GetFileName(dir), "current", StringComparison.OrdinalIgnoreCase)) yield break;
        var releases = Path.Combine(root, "releases");
        string[] found;
        try { found = Directory.GetDirectories(releases); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { yield break; }
        foreach (var release in found) yield return Path.Combine(release, TrayExecutable);
    }

    public ImageCheckResult Check(int processId)
    {
        var image = _imageOf(processId);
        if (string.IsNullOrEmpty(image)) return new(false, $"image of process {processId} not readable");
        foreach (var allowed in allowedImages())
        {
            if (PipeNative.ToNtPath(allowed) is { } nt && string.Equals(nt, image, StringComparison.OrdinalIgnoreCase))
                return new(true, image);
        }
        return new(false, $"image {image} is not an installed tray");
    }
}

/// <summary>The client check of docs/13 §8.4, as one pure decision.</summary>
public static class PipeClientVerifier
{
    /// <summary>Null when <paramref name="client"/> may talk to the service, else why not (for the log).</summary>
    public static string? Verify(PipeClientInfo client, ConsoleSession? console, IClientImageCheck images)
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentNullException.ThrowIfNull(images);
        if (console is null) return "no user at the console";
        // Step 1: the token, read by impersonation, must be the console user's, in the console session.
        if (client.TokenUser is null || client.TokenSessionId is null) return "client token not readable";
        if (client.TokenUser != console.UserSid) return $"client user {client.TokenUser.Value} is not the console user {console.UserSid.Value}";
        if (client.TokenSessionId != console.SessionId) return $"client token session {client.TokenSessionId} is not the console session {console.SessionId}";
        if (client.PipeSessionId != console.SessionId) return $"client pipe session {client.PipeSessionId?.ToString() ?? "?"} is not the console session {console.SessionId}";
        // Step 2: the process must be the installed tray.
        if (client.ProcessId is not { } pid) return "client process id not readable";
        var image = images.Check(pid);
        return image.Ok ? null : $"client process {pid}: {image.Detail}";
    }
}
