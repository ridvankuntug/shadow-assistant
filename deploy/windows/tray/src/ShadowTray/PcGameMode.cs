using System.Text.Json;

namespace ShadowTray;

/// <summary>
/// <c>pc_game_mode_on</c> / <c>pc_game_mode_off</c> (T91): turns <see cref="GameModeController"/> on or off for the
/// Core and answers with what docker really did. No WinForms.
/// </summary>
/// <remarks>
/// The change itself is <paramref name="set"/>, which the tray runs under the same one-docker-command-at-a-time
/// rule as its menu; it returns null when another docker command is running (answered <c>busy</c>, nothing queued).
/// docker ends or is ended before <see cref="DockerWait"/> (<see cref="DockerCompose.CommandLimit"/>, answered <c>timeout</c>).
/// The wait here is the last resort, so that an answer always goes out: the same <c>timeout</c>, while the change goes on.
/// </remarks>
public sealed class PcGameModeControl(Func<bool, Task<GameModeResult?>> set, TimeProvider? time = null, TimeSpan? dockerWait = null)
{
    /// <summary>Below the service's <c>TrayHubOptions.SlowTrayWait</c> (110 s) and the Core's 120 s.</summary>
    public static readonly TimeSpan DockerWait = TimeSpan.FromSeconds(100);

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly TimeSpan _wait = dockerWait ?? DockerWait;

    /// <summary>The <c>ok</c> and <c>data</c> of the answer.</summary>
    public async Task<(bool Ok, JsonElement Data)> SetAsync(bool on)
    {
        GameModeResult? result;
        try
        {
            result = await set(on).WaitAsync(_wait, _time).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            return (false, Json(new() { ["reason"] = GameModeReasons.Timeout }));
        }
        if (result is null) return (false, Json(new() { ["reason"] = GameModeReasons.Busy }));
        var data = new Dictionary<string, object>();
        if (result.Already) data["already"] = true;
        if (result.ServicesNotStarted) data["servicesNotStarted"] = true;
        if (result.NotSaved) data["notSaved"] = true;
        if (result.Reason is not null) data["reason"] = result.Reason;
        if (result.ExitCode is { } code) data["exitCode"] = code;
        return (result.Ok, Json(data));
    }

    private static JsonElement Json(Dictionary<string, object> data) => JsonSerializer.SerializeToElement(data);
}
