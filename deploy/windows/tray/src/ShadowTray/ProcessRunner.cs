using System.Diagnostics;

namespace ShadowTray;

/// <summary>Runs a program (git, the Claude CLI): no shell, no window, and a time limit that ends the processes it started too.</summary>
internal static class ProcessRunner
{
    /// <summary>How long an ended program may take to be gone, and its output to be read.</summary>
    private static readonly TimeSpan EndWait = TimeSpan.FromSeconds(5);

    /// <returns>Exit code null: it did not start, or it was ended at its time limit.</returns>
    /// <exception cref="OperationCanceledException"><paramref name="cancel"/>; the program is ended.</exception>
    public static async Task<(int? ExitCode, byte[] Output, byte[] Error)> RunAsync(ProcessStartInfo psi, byte[]? input, TimeSpan limit, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardInput = psi.RedirectStandardOutput = psi.RedirectStandardError = true;

        using var p = new Process { StartInfo = psi };
        try
        {
            p.Start();
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or IOException)
        {
            return (null, [], []);
        }
        using MemoryStream output = new(), error = new();
        var read = Task.WhenAll(p.StandardOutput.BaseStream.CopyToAsync(output, CancellationToken.None),
            p.StandardError.BaseStream.CopyToAsync(error, CancellationToken.None));
        var write = WriteAsync(p, input);

        using var ended = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        ended.CancelAfter(limit);
        var inTime = true;
        try
        {
            await p.WaitForExitAsync(ended.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!p.HasExited)
        {
            inTime = false;
            await EndAsync(p).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Ended at the last moment: its exit code is the outcome.
        }
        try
        {
            await Task.WhenAll(read, write).WaitAsync(EndWait, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception e) when (e is TimeoutException or IOException)
        {
            // Something a hook left running holds the output open; the program's own part is there.
        }
        if (!inTime) cancel.ThrowIfCancellationRequested();
        return (inTime ? p.ExitCode : null, output.ToArray(), error.ToArray());
    }

    private static async Task WriteAsync(Process p, byte[]? input)
    {
        try
        {
            if (input is not null) await p.StandardInput.BaseStream.WriteAsync(input, CancellationToken.None).ConfigureAwait(false);
            p.StandardInput.Close();
        }
        catch (IOException)
        {
            // It ended without reading all of it: its exit code says the rest.
        }
    }

    private static async Task EndAsync(Process p)
    {
        try
        {
            p.Kill(entireProcessTree: true);
            await p.WaitForExitAsync(CancellationToken.None).WaitAsync(EndWait).ConfigureAwait(false);
        }
        catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException or AggregateException or TimeoutException)
        {
            // Gone already, or Windows does not let it go: nothing more to do.
        }
    }
}
