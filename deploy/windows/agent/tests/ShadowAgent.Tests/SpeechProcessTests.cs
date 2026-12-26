using System.Collections.Concurrent;
using System.Diagnostics;
using System.Security.AccessControl;
using System.Security.Principal;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>Real child processes in a job object, and the folder check on real ACLs in a temporary folder.</summary>
public sealed class SpeechProcessTests : IDisposable
{
    private static readonly string System32 = Environment.SystemDirectory;
    private readonly string _dir = Path.Combine(Path.GetTempPath(), "shadow-agent-tests-" + Guid.NewGuid().ToString("N"));

    public SpeechProcessTests() => Directory.CreateDirectory(_dir);

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    private SpeechLaunch PowerShell(string script)
    {
        var file = Path.Combine(_dir, "child.ps1");
        File.WriteAllText(file, script);
        return new SpeechLaunch("test", Path.Combine(System32, "WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], System32,
            new Dictionary<string, string> { ["SystemRoot"] = Environment.GetEnvironmentVariable("SystemRoot")!, ["PATH"] = System32, ["SHADOW_X"] = "ş 1" });
    }

    private static bool Alive(int pid)
    {
        try { using var p = Process.GetProcessById(pid); return !p.HasExited; }
        catch (ArgumentException) { return false; }
    }

    [Fact]
    public async Task Output_exit_code_and_a_built_environment()
    {
        var lines = new ConcurrentQueue<string>();
        using var child = new JobSpeechLauncher(new ListLogger()).Start(PowerShell("""
            Write-Output "x=$($env:SHADOW_X.Length) user=[$env:USERNAME]"
            [Console]::Error.WriteLine('from stderr')
            exit 7
            """), lines.Enqueue);
        Assert.Equal(7, await child.Exited.WaitAsync(TimeSpan.FromSeconds(60)));
        await Wait.UntilAsync(() => lines.Count >= 2, "both lines");
        Assert.Contains("x=3 user=[]", lines);
        Assert.Contains("from stderr", lines);
    }

    [Fact]
    public async Task Closing_the_job_ends_the_child_and_what_it_started()
    {
        var lines = new ConcurrentQueue<string>();
        var child = new JobSpeechLauncher(new ListLogger()).Start(PowerShell("""
            $info = New-Object Diagnostics.ProcessStartInfo "$env:SystemRoot\System32\ping.exe", '-n 600 127.0.0.1'
            $info.UseShellExecute = $false # no window on the user's screen
            $info.CreateNoWindow = $true
            $p = [Diagnostics.Process]::Start($info)
            Write-Output "grandchild=$($p.Id)"
            Start-Sleep 600
            """), lines.Enqueue);
        int Grandchild() => lines.FirstOrDefault(l => l.StartsWith("grandchild=")) is { } l ? int.Parse(l["grandchild=".Length..]) : 0;
        await Wait.UntilAsync(() => Grandchild() != 0, "grandchild started", 120_000); // PowerShell's first start on a CI runner can take over 30 s
        Assert.True(Alive(child.Id));
        Assert.True(Alive(Grandchild()));

        // The same thing Windows does when the service process is gone: the last handle of the job closes.
        child.Dispose();
        await Wait.UntilAsync(() => !Alive(child.Id) && !Alive(Grandchild()), "both ended");
    }

    [Fact]
    public void A_token_without_a_service_SID_is_left_alone() => Assert.False(ServiceTokenDacl.GrantServiceSid());

    [Fact]
    public async Task A_line_without_an_end_is_cut()
    {
        var lines = new List<string>();
        await SpeechOutput.PumpAsync(new StringReader(new string('a', 50_000) + "\r\n\nb"), lines.Add);
        Assert.Equal([new string('a', SpeechOutput.MaxLineChars), "b"], lines);
    }

    [Fact]
    public void Folder_check_refuses_an_untrusted_owner_a_writable_file_a_junction_and_a_missing_folder()
    {
        var me = WindowsIdentity.GetCurrent().User!;
        var tree = Directory.CreateDirectory(Path.Combine(_dir, "speech")).FullName;
        var file = Path.Combine(Directory.CreateDirectory(Path.Combine(tree, "a", "b")).FullName, "x.py");
        File.WriteAllText(file, "");
        // Exactly SYSTEM and this user, whatever the temp folder's ACL is; this user stands for Administrators.
        var acl = new DirectorySecurity();
        acl.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { me, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) })
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
        new DirectoryInfo(tree).SetAccessControl(acl);
        string? Check(params SecurityIdentifier[] trusted) => SpeechFolderCheck.Problem([tree], [tree], CancellationToken.None, trusted);

        var owner = (SecurityIdentifier)new FileInfo(file).GetAccessControl().GetOwner(typeof(SecurityIdentifier))!;
        Assert.Null(Check(me, owner));
        Assert.NotNull(Check()); // this user may write, and is not trusted

        var users = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);
        void Grant(FileSystemRights rights)
        {
            var fileAcl = new FileInfo(file).GetAccessControl();
            fileAcl.SetAccessRule(new FileSystemAccessRule(users, rights, AccessControlType.Allow));
            new FileInfo(file).SetAccessControl(fileAcl);
        }
        Grant(FileSystemRights.ReadAndExecute);
        Assert.Null(Check(me, owner));
        Grant(FileSystemRights.ReadAndExecute | FileSystemRights.AppendData);
        Assert.Contains("x.py can be changed by S-1-5-32-545", Check(me, owner));
        File.Delete(file);
        Assert.Null(Check(me, owner));

        var link = Path.Combine(tree, "link");
        using (var mklink = Process.Start(new ProcessStartInfo("cmd.exe", $"/c mklink /J \"{link}\" \"{_dir}\"") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true })!)
            mklink.WaitForExit();
        Assert.Contains("is a link or junction", Check(me, owner));
        Directory.Delete(link);
        Assert.Contains("is missing", SpeechFolderCheck.Problem([], [Path.Combine(tree, "none")], CancellationToken.None, me, owner));
    }
}
