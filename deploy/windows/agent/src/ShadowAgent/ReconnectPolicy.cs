namespace ShadowAgent;

/// <summary>
/// Reconnect timing of docs/13 §1.4: 1, 2, 4, 8, 16, 30 s (30 s cap), each multiplied by a
/// random factor in [0.5, 1.0) ("50-100 % jitter"); the counter resets after 60 s connected;
/// after a 4401 / 4400 only every 5 min.
/// </summary>
public sealed class ReconnectPolicy(Func<double> random)
{
    private static readonly TimeSpan[] Steps =
    [
        TimeSpan.FromSeconds(1), TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(4),
        TimeSpan.FromSeconds(8), TimeSpan.FromSeconds(16), TimeSpan.FromSeconds(30),
    ];

    /// <summary>A connection that lasted this long resets the backoff counter.</summary>
    public static readonly TimeSpan StableAfter = TimeSpan.FromSeconds(60);

    /// <summary>Retry interval after the Core refused us (4401 / 4400) or replaced us (4409).</summary>
    public static readonly TimeSpan RefusedRetry = TimeSpan.FromMinutes(5);

    private readonly Func<double> _random = random ?? throw new ArgumentNullException(nameof(random));

    /// <summary>The un-jittered step for the <paramref name="attempt"/>-th retry in a row (0-based).</summary>
    public static TimeSpan Step(int attempt) => Steps[Math.Clamp(attempt, 0, Steps.Length - 1)];

    /// <summary>The wait before retry number <paramref name="attempt"/> (0-based), with jitter.</summary>
    public TimeSpan Delay(int attempt)
    {
        var r = _random();
        // A broken random source must not turn into a zero or negative wait (a tight loop).
        if (double.IsNaN(r) || r < 0) r = 0;
        if (r >= 1) r = 0.999999;
        return Step(attempt) * (0.5 + 0.5 * r);
    }
}
