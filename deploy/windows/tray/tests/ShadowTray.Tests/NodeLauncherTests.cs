using System.Collections.Concurrent;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>Starts a real process (Windows PowerShell stands in for node).</summary>
public sealed class NodeLauncherTests
{
    private static readonly string PowerShell =
        Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");

    [Fact]
    public async Task Exited_completes_only_after_all_output_was_read()
    {
        // A short-lived "crash": lots of stderr, a last line, a non-zero code.
        const string script =
            "1..3000 | % { [Console]::Error.WriteLine('line ' + $_) }; " +
            "[Console]::Error.WriteLine('FATAL last line'); exit 3";
        var lines = new ConcurrentQueue<string>();
        var warnings = new ConcurrentQueue<string>();
        using var launcher = new NodeLauncher(PowerShell, script, Path.GetTempPath(), warnings.Enqueue);
        // A slow consumer (like a busy log file) keeps the reader behind the
        // process, so the process exits while lines are still unread.
        using var proc = launcher.Start(line =>
        {
            var until = System.Diagnostics.Stopwatch.GetTimestamp() + System.Diagnostics.Stopwatch.Frequency / 2000;
            while (System.Diagnostics.Stopwatch.GetTimestamp() < until) { }
            lines.Enqueue(line);
        });

        var code = await proc.Exited.WaitAsync(TimeSpan.FromSeconds(60));
        // Snapshot right when Exited completes: nothing may arrive later.
        var seen = lines.ToArray();

        Assert.Equal(3, code);
        Assert.Equal("FATAL last line", seen[^1]);
        Assert.Equal(3001, seen.Count(l => l.StartsWith("line ", StringComparison.Ordinal) || l == "FATAL last line"));
        Assert.Empty(warnings);
    }

    [Fact]
    public async Task The_given_environment_reaches_the_process_on_top_of_the_trays()
    {
        // T21.1 / T21.6: the development Core gets SHADOW_ROLE=dev and its own port; the tray's own PATH stays.
        const string script = "[Console]::Out.WriteLine('role=' + $env:SHADOW_ROLE + ' port=' + $env:CORE_PORT + ' path=' + [bool]$env:PATH)";
        var lines = new ConcurrentQueue<string>();
        var env = new Dictionary<string, string> { ["SHADOW_ROLE"] = "dev", ["CORE_PORT"] = "8710" };
        using var launcher = new NodeLauncher(PowerShell, script, Path.GetTempPath(), _ => { }, env);
        using var proc = launcher.Start(lines.Enqueue);
        Assert.Equal(0, await proc.Exited.WaitAsync(TimeSpan.FromSeconds(60)));
        Assert.Contains("role=dev port=8710 path=True", lines);
        Assert.EndsWith("with CORE_PORT=8710 SHADOW_ROLE=dev", launcher.Describe());
    }

    [Fact]
    public async Task The_given_environment_wins_over_the_trays_own_value()
    {
        // T21.2: SHADOW_DATA_DIR from the tray's environment must not reach the development Core.
        var name = "SHADOW_TRAY_TEST_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        Environment.SetEnvironmentVariable(name, "tray");
        try
        {
            var script = "[Console]::Out.WriteLine('value=' + $env:" + name + ")";
            var lines = new ConcurrentQueue<string>();
            using var launcher = new NodeLauncher(PowerShell, script, Path.GetTempPath(), _ => { },
                new Dictionary<string, string> { [name] = "mirror" });
            using var proc = launcher.Start(lines.Enqueue);
            Assert.Equal(0, await proc.Exited.WaitAsync(TimeSpan.FromSeconds(60)));
            Assert.Contains("value=mirror", lines);
            Assert.EndsWith($"with {name}=mirror", launcher.Describe());
        }
        finally
        {
            Environment.SetEnvironmentVariable(name, null);
        }
    }

    [Fact]
    public void Ctrl_c_is_not_sent_when_the_helper_cannot_be_started()
    {
        var old = ConsoleCtrl.HelperPath;
        try
        {
            ConsoleCtrl.HelperPath = Path.Combine(Path.GetTempPath(), "does-not-exist-" + Guid.NewGuid().ToString("N") + ".exe");
            var warnings = new List<string>();
            Assert.False(ConsoleCtrl.SendCtrlC(Environment.ProcessId, warnings.Add));
            Assert.Single(warnings);
        }
        finally
        {
            ConsoleCtrl.HelperPath = old;
        }
    }
}
