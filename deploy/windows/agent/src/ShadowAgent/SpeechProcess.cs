using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;
using Microsoft.Extensions.Logging;
using Microsoft.Win32.SafeHandles;

namespace ShadowAgent;

/// <summary>A running child. Disposing it ends it, with everything it started.</summary>
public interface ISpeechProcess : IDisposable
{
    int Id { get; }
    /// <summary>Completes with the exit code.</summary>
    Task<int> Exited { get; }
}

/// <summary>Starts a child (an interface so the supervision can be tested without processes).</summary>
public interface ISpeechLauncher
{
    /// <param name="output">Gets every line of stdout and stderr, from any thread.</param>
    ISpeechProcess Start(SpeechLaunch launch, Action<string> output);
}

/// <summary>
/// Starts the program itself (no shell, no window) and puts it into a job object that Windows closes with this
/// process: a stopped, crashed or killed service leaves no child behind.
/// </summary>
[SupportedOSPlatform("windows")]
public sealed class JobSpeechLauncher(ILogger log) : ISpeechLauncher
{
    // Once, and only when something is really started.
    private readonly Lazy<bool> _tokenReady = new(() =>
    {
        try { return ServiceTokenDacl.GrantServiceSid(); }
        catch (Win32Exception e)
        {
            // Not fatal: whether it is needed depends on what Windows itself put into the token.
            log.LogWarning("the service token's default DACL could not be extended ({Error}); starting children may fail", AgentLink.Describe(e));
            return false;
        }
    });

    public ISpeechProcess Start(SpeechLaunch launch, Action<string> output)
    {
        _ = _tokenReady.Value;
        var info = new ProcessStartInfo(launch.FileName)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = launch.WorkingDirectory,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var a in launch.Arguments) info.ArgumentList.Add(a);
        info.Environment.Clear();
        foreach (var (name, value) in launch.Environment) info.Environment[name] = value;

        var job = JobObject.CreateKillOnClose();
        Process? process = null;
        try
        {
            process = Process.Start(info) ?? throw new InvalidOperationException("no process was started");
            // Python has started nothing of its own yet in the moment between the two calls.
            job.Assign(process.SafeHandle);
            process.StandardInput.Close();
            return new JobProcess(process, job, output);
        }
        catch
        {
            try { process?.Kill(entireProcessTree: true); }
            catch (Exception e) when (e is InvalidOperationException or Win32Exception) { } // gone already
            process?.Dispose();
            job.Dispose();
            throw;
        }
    }

    private sealed class JobProcess : ISpeechProcess
    {
        /// <summary>How long <see cref="Dispose"/> waits for the ended process, so its port is free for the next one.</summary>
        private const int GoneWaitMs = 2000;

        private readonly Process _process;
        private readonly JobObject _job;

        public JobProcess(Process process, JobObject job, Action<string> output)
        {
            _process = process;
            _job = job;
            Id = process.Id;
            _ = SpeechOutput.PumpAsync(process.StandardOutput, output);
            _ = SpeechOutput.PumpAsync(process.StandardError, output);
            Exited = WaitAsync();
        }

        public int Id { get; }
        public Task<int> Exited { get; }

        private async Task<int> WaitAsync()
        {
            await _process.WaitForExitAsync().ConfigureAwait(false);
            return _process.ExitCode;
        }

        public void Dispose()
        {
            _job.Dispose();
            // The Process object goes only after Exited is done with it.
            if (Exited.Wait(GoneWaitMs)) _process.Dispose();
        }
    }
}

/// <summary>Turns a child's output into lines of bounded length.</summary>
internal static class SpeechOutput
{
    /// <summary>The rest of a longer line is dropped: a child must not fill the memory or the log with one line.</summary>
    public const int MaxLineChars = 2000;

    /// <summary>Reads until the child closes the stream; never throws (a full pipe would block the child, so it always reads on).</summary>
    public static async Task PumpAsync(TextReader reader, Action<string> output)
    {
        var buffer = new char[4096];
        var line = new StringBuilder();
        try
        {
            int n;
            while ((n = await reader.ReadAsync(buffer).ConfigureAwait(false)) > 0)
            {
                foreach (var c in buffer.AsSpan(0, n))
                {
                    if (c == '\n') Flush();
                    else if (c != '\r' && line.Length < MaxLineChars) line.Append(c);
                }
            }
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException)
        {
            // The child is gone.
        }
        Flush();

        void Flush()
        {
            if (line.Length > 0) output(line.ToString());
            line.Clear();
        }
    }
}

/// <summary>A Windows job object whose processes end when its last handle closes.</summary>
[SupportedOSPlatform("windows")]
internal sealed class JobObject : SafeHandleZeroOrMinusOneIsInvalid
{
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public nuint MinimumWorkingSetSize;
        public nuint MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
        public nuint ProcessMemoryLimit;
        public nuint JobMemoryLimit;
        public nuint PeakProcessMemoryUsed;
        public nuint PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateJobObjectW")]
    private static extern JobObject CreateJobObject(IntPtr securityAttributes, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(JobObject job, int infoClass, ref ExtendedLimits info, int length);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(JobObject job, SafeProcessHandle process);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    public JobObject() : base(ownsHandle: true) { }

    /// <summary>The handle is not inheritable (no security attributes), so no child keeps its own job open.</summary>
    public static JobObject CreateKillOnClose()
    {
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job.IsInvalid) throw new Win32Exception(Marshal.GetLastPInvokeError());
        var limits = new ExtendedLimits { Basic = { LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE } };
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref limits, Marshal.SizeOf<ExtendedLimits>()))
        {
            var error = Marshal.GetLastPInvokeError();
            job.Dispose();
            throw new Win32Exception(error);
        }
        return job;
    }

    public void Assign(SafeProcessHandle process)
    {
        if (!AssignProcessToJobObject(this, process)) throw new Win32Exception(Marshal.GetLastPInvokeError());
    }

    protected override bool ReleaseHandle() => CloseHandle(handle);
}
