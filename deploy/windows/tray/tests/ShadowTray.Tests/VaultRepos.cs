using System.Diagnostics;
using System.Security.Cryptography;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>
/// Real git repositories in a temp folder: a bare remote, the PC's vault and another clone that pushes (the Pi). They are
/// made once and copied for each test.
/// </summary>
public abstract class VaultRepos : IDisposable
{
    protected const string Note = "🔮 Şadov/ığüşöç notu.md";

    private static readonly Lazy<string> Made = new(Make);
    protected static readonly string GitExe = GitRunner.Find(Environment.GetEnvironmentVariable) ?? throw new InvalidOperationException("git.exe is needed");

    protected readonly string _root = NewFolder();
    protected readonly List<string> _told = [], _log = [];
    protected readonly SetTime _time = new();
    protected bool _paused;

    protected sealed class SetTime : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = new(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        public override DateTimeOffset GetUtcNow() => Now;
    }

    protected string Vault => Path.Combine(_root, "vault");
    protected string Pi => Path.Combine(_root, "pi");
    protected string Remote => Path.Combine(_root, "remote.git");

    protected VaultRepos()
    {
        foreach (var dir in Directory.EnumerateDirectories(Made.Value, "*", SearchOption.AllDirectories)) Directory.CreateDirectory(_root + dir[Made.Value.Length..]);
        foreach (var file in Directory.EnumerateFiles(Made.Value, "*", SearchOption.AllDirectories)) File.Copy(file, _root + file[Made.Value.Length..]);
        foreach (var clone in new[] { Vault, Pi })
        {
            var config = Path.Combine(clone, ".git", "config");
            File.WriteAllText(config, File.ReadAllText(config).Replace(Path.GetFileName(Made.Value), Path.GetFileName(_root), StringComparison.Ordinal));
        }
    }

    private static string NewFolder() => Path.Combine(Path.GetTempPath(), "vault-pull-" + Guid.NewGuid().ToString("N"));

    private static string Make()
    {
        var root = NewFolder();
        string remote = Path.Combine(root, "remote.git"), pi = Path.Combine(root, "pi");
        Directory.CreateDirectory(root);
        AppDomain.CurrentDomain.ProcessExit += (_, _) => Delete(root);
        Git(root, "init", "-q", "--bare", "-b", "main", remote);
        Clone(root, remote, pi);
        Write(pi, Note, "one\n");
        Write(pi, "other.md", "other\n");
        Write(pi, ".gitignore", "*.local\n");
        Commit(pi, "start");
        Git(pi, "push", "-q", "-u", "origin", "main");
        Clone(root, remote, Path.Combine(root, "vault"));
        return root;
    }

    public void Dispose() => Delete(_root);

    private static void Delete(string root)
    {
        foreach (var f in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories)) File.SetAttributes(f, FileAttributes.Normal);
        Directory.Delete(root, recursive: true);
    }

    /// <summary>With its own settings, so the ones of the PC the tests run on do not matter.</summary>
    private static void Clone(string root, string remote, string dir) => Git(root, "clone", "-q", "-c", "user.name=test", "-c", "user.email=test@example.invalid",
        "-c", "commit.gpgSign=false", "-c", "core.autocrlf=false", "-c", "core.hooksPath=.git/hooks", remote, dir);

    protected static string Git(string dir, params string[] args)
    {
        var psi = new ProcessStartInfo("git") { WorkingDirectory = dir, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true,
            StandardOutputEncoding = System.Text.Encoding.UTF8 };
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi)!;
        var error = p.StandardError.ReadToEndAsync();
        var output = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        Assert.True(p.ExitCode == 0, $"git {string.Join(' ', args)}: {error.Result}");
        return output.Trim();
    }

    protected static void Write(string dir, string path, string text)
    {
        var full = Path.Combine(dir, path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllText(full, text);
    }

    protected static void Commit(string dir, string message)
    {
        Git(dir, "add", "-A");
        Git(dir, "commit", "-q", "-m", message);
    }

    protected void Push(string message)
    {
        Commit(Pi, message);
        Git(Pi, "push", "-q", "-u", "origin", "main");
    }

    protected string Read(string path) => File.ReadAllText(Path.Combine(Vault, path));

    protected string Head => Git(Vault, "rev-parse", "HEAD");

    /// <summary>Everything a refused round must leave alone: HEAD, the branch, the index and every file, byte for byte.</summary>
    protected string Snapshot()
    {
        var git = Path.Combine(Vault, ".git");
        var files = Directory.EnumerateFiles(Vault, "*", SearchOption.AllDirectories).Where(f => !f.StartsWith(git + "\\", StringComparison.Ordinal))
            .Concat([Path.Combine(git, "HEAD"), Path.Combine(git, "index"), Path.Combine(git, "config"), Path.Combine(git, "refs", "heads", "main")]).Order(StringComparer.Ordinal);
        return string.Join('\n', files.Select(f => f + " " + Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(f)))))
            + $"\nstash {File.Exists(Path.Combine(git, "refs", "stash"))} merge {File.Exists(Path.Combine(git, "MERGE_HEAD"))}";
    }
}
