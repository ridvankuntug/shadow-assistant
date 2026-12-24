using ShadowTray;

namespace ShadowTray.Tests;

public sealed class SettingsTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "shadowtray-repo-" + Guid.NewGuid().ToString("N"));

    public SettingsTests()
    {
        Directory.CreateDirectory(Path.Combine(_root, "core", "dist"));
        File.WriteAllText(Path.Combine(_root, "services.yaml"), "services: []\n");
        File.WriteAllText(Path.Combine(_root, "core", "dist", "index.js"), "");
        Directory.CreateDirectory(Path.Combine(_root, "bin"));
        File.WriteAllText(Path.Combine(_root, "bin", "node.exe"), "");
    }

    public void Dispose() => Directory.Delete(_root, recursive: true);

    private Func<string, string?> Env(params (string Key, string Value)[] vars)
    {
        var d = vars.ToDictionary(v => v.Key, v => v.Value, StringComparer.OrdinalIgnoreCase);
        d.TryAdd("PATH", Path.Combine(_root, "bin"));
        d.TryAdd("LOCALAPPDATA", Path.Combine(_root, "lad"));
        return k => d.GetValueOrDefault(k);
    }

    [Fact]
    public void The_talk_hotkey_has_a_default_can_be_off_and_is_never_replaced_silently()
    {
        TraySettings With(string? value) => TraySettings.Resolve(["--repo-root", _root],
            value is null ? Env() : Env((TraySettings.TalkHotkeyKey, value)), _root);

        Assert.Equal(Hotkey.Default, With(null).TalkHotkey?.Text);
        Assert.Equal("Ctrl+Alt+S", With("ctrl+alt+s").TalkHotkey?.Text);
        Assert.Null(With("off").TalkHotkey);
        Assert.Empty(With("off").Warnings);
        var bad = With("Space");
        Assert.Null(bad.TalkHotkey);
        Assert.Contains(bad.Warnings, w => w.Contains(TraySettings.TalkHotkeyKey, StringComparison.Ordinal));
        Assert.Empty(bad.Problems);
    }

    [Theory]
    [InlineData(null, true, false)]
    [InlineData("On", true, false)]
    [InlineData("off", false, false)]
    [InlineData("0", false, true)] // meant as off, surely not as on
    public void The_wake_word_is_allowed_unless_switched_off(string? value, bool allowed, bool warns)
    {
        var s = TraySettings.Resolve(["--repo-root", _root], value is null ? Env() : Env((TraySettings.WakeWordKey, value)), _root);
        Assert.Equal(allowed, s.WakeWord);
        Assert.Equal(warns, s.Warnings.Any(w => w.Contains(TraySettings.WakeWordKey, StringComparison.Ordinal)));
    }

    [Fact]
    public void Finds_the_repo_root_by_walking_up_from_the_exe()
    {
        var exeDir = Path.Combine(_root, "deploy", "windows", "tray", "publish");
        Directory.CreateDirectory(exeDir);
        var s = TraySettings.Resolve([], Env(), exeDir);
        Assert.Equal(_root, s.RepoRoot);
        Assert.Empty(s.Problems);
        Assert.Empty(s.StartProblems());
        Assert.Equal(Path.Combine(_root, "core", "dist", "index.js"), s.CoreEntry);
        Assert.Equal(Path.Combine(_root, "bin", "node.exe"), s.NodePath);
        Assert.Equal(Path.Combine(_root, "lad", "ShadowAssistant", "logs"), s.LogDir);
        Assert.Equal(new Uri("http://127.0.0.1:8710/"), s.CoreBaseUrl);
        Assert.Equal(8710, s.DevCorePort);
        Assert.Equal(8703, s.UiPort);
    }

    [Fact]
    public void Arguments_win_over_environment()
    {
        var other = Path.Combine(_root, "other-node.exe");
        File.WriteAllText(other, "");
        var s = TraySettings.Resolve(
            ["--repo-root", _root, "--node-path", other, "--log-dir", Path.Combine(_root, "L")],
            Env(("SHADOW_NODE_PATH", "C:\\nowhere\\node.exe"), ("SHADOW_CORE_LOG_DIR", "C:\\elsewhere")),
            Path.GetTempPath());
        Assert.Equal(other, s.NodePath);
        Assert.Equal(Path.Combine(_root, "L"), s.LogDir);
        Assert.Empty(s.StartProblems());
    }

    [Fact]
    public void Environment_is_used_without_arguments()
    {
        var s = TraySettings.Resolve([], Env(("SHADOW_REPO_ROOT", _root), ("SHADOW_CORE_LOG_DIR", Path.Combine(_root, "E"))), Path.GetTempPath());
        Assert.Equal(_root, s.RepoRoot);
        Assert.Equal(Path.Combine(_root, "E"), s.LogDir);
    }

    [Fact]
    public void Reports_missing_root_node_and_build()
    {
        var empty = Path.Combine(_root, "empty");
        Directory.CreateDirectory(empty);
        var s = TraySettings.Resolve([], k => k == "PATH" ? empty : null, Path.GetPathRoot(empty)!);
        Assert.Null(s.RepoRoot);
        Assert.Contains(s.Problems, p => p.Contains("Repo kökü bulunamadı"));
        Assert.Contains(s.Problems, p => p.Contains("node.exe bulunamadı"));

        File.Delete(Path.Combine(_root, "core", "dist", "index.js"));
        var s2 = TraySettings.Resolve(["--repo-root", _root], Env(), _root);
        Assert.Empty(s2.Problems);
        Assert.Contains(s2.StartProblems(), p => p.Contains("Core derlenmemiş"));
    }

    [Fact]
    public void Invalid_repo_root_and_missing_values_are_problems()
    {
        var s = TraySettings.Resolve(["--repo-root", Path.Combine(_root, "core")], Env(), _root);
        Assert.Contains(s.Problems, p => p.Contains("Repo kökü geçersiz"));
        var s2 = TraySettings.Resolve(["--node-path"], Env(), _root);
        Assert.Contains(s2.Problems, p => p.Contains("değer eksik"));
    }

    [Fact]
    public void Unknown_arguments_are_warnings_and_do_not_block_the_start()
    {
        var s = TraySettings.Resolve(["--bogus", "--repo-root", _root, "--Extra"], Env(), _root);
        Assert.Empty(s.Problems);
        Assert.Empty(s.StartProblems());
        Assert.Equal(_root, s.RepoRoot);
        Assert.Equal(2, s.Warnings.Count);
        Assert.Contains(s.Warnings, w => w.Contains("--bogus"));
        Assert.Contains(s.Warnings, w => w.Contains("--Extra"));

        Assert.Empty(TraySettings.Resolve(["--repo-root", _root], Env(), _root).Warnings);
    }

    [Fact]
    public void Dev_core_and_ui_ports_come_from_dotenv_with_environment_winning()
    {
        File.WriteAllText(Path.Combine(_root, ".env"), "SHADOW_DEV_CORE_PORT=9810\nSHADOW_UI_PORT=9803\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(), _root);
        Assert.Equal(new Uri("http://127.0.0.1:9810/"), s.CoreBaseUrl);
        Assert.Equal(9810, s.DevCorePort);
        Assert.Equal(9803, s.UiPort);

        var s2 = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DEV_CORE_PORT", "9910")), _root);
        Assert.Equal(9910, s2.CoreBaseUrl.Port);
        Assert.Equal(9910, s2.DevCorePort);
    }

    [Fact]
    public void Production_core_host_and_port_are_not_used_for_the_development_core()
    {
        // T21.6: a .env still naming the PC Core of before T16.1 (8700, a LAN address) must not move the development Core there.
        File.WriteAllText(Path.Combine(_root, ".env"), "CORE_HOST=192.0.2.5\nCORE_PORT=8700\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("CORE_PORT", "8700")), _root);
        Assert.Equal(new Uri("http://127.0.0.1:8710/"), s.CoreBaseUrl);
        Assert.Equal("8710", s.DevCoreEnvironment["CORE_PORT"]);
        Assert.Empty(s.Warnings);
    }

    [Fact]
    public void Development_core_environment_sets_role_dev_loopback_and_the_dev_port()
    {
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DEV_CORE_PORT", "9811")), _root);
        Assert.Equal(
            new Dictionary<string, string>
            {
                ["SHADOW_ROLE"] = "dev",
                ["CORE_HOST"] = "127.0.0.1",
                ["CORE_PORT"] = "9811",
                ["SHADOW_DATA_DIR"] = Path.Combine(_root, "lad", "ShadowAssistant", "mirror-rehearsal", "data"),
            },
            s.DevCoreEnvironment);
    }

    [Fact]
    public void Development_core_data_dir_is_the_rehearsal_mirror_not_the_env_value()
    {
        // T21.2: a SHADOW_DATA_DIR in .env or the tray's environment (the production Core's live folder) is not used.
        var live = Path.Combine(_root, "vault", ".shadow-assistant");
        File.WriteAllText(Path.Combine(_root, ".env"), $"SHADOW_DATA_DIR={live}\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DATA_DIR", live)), _root);
        var rehearsal = Path.Combine(_root, "lad", "ShadowAssistant", "mirror-rehearsal", "data");
        Assert.Equal(MirrorTargetKind.Rehearsal, s.Mirror.Kind);
        Assert.Equal(rehearsal, s.Mirror.DataDir);
        Assert.Equal(rehearsal, s.DevCoreEnvironment[TraySettings.DataDirKey]);
        Assert.Empty(s.StartProblems());
        // Not created by the settings: the mirror writer owns the folder, the Core reads it missing as empty.
        Assert.False(Directory.Exists(Path.Combine(_root, "lad")));
    }

    [Fact]
    public void Development_core_data_dir_follows_a_live_mirror_target()
    {
        var vault = Path.Combine(_root, "vault");
        Directory.CreateDirectory(vault);
        var s = TraySettings.Resolve(["--repo-root", _root],
            Env(("SHADOW_MIRROR_TARGET", "live"), ("SHADOW_VAULT_DIR", vault), ("SHADOW_DATA_DIR", Path.Combine(_root, "elsewhere"))), _root);
        Assert.Equal(MirrorTargetKind.Live, s.Mirror.Kind);
        Assert.Equal(Path.Combine(vault, ".shadow-assistant"), s.DevCoreEnvironment[TraySettings.DataDirKey]);
        Assert.Empty(s.StartProblems());
    }

    [Fact]
    public void A_live_mirror_target_without_a_vault_keeps_the_development_core_from_starting()
    {
        // The data root is off: no SHADOW_DATA_DIR, so the Core would fall back to .env; it must not start.
        File.WriteAllText(Path.Combine(_root, ".env"), $"SHADOW_DATA_DIR={Path.Combine(_root, "live")}\n");
        var s = TraySettings.Resolve(["--repo-root", _root],
            Env(("SHADOW_MIRROR_TARGET", "live"), ("SHADOW_VAULT_DIR", Path.Combine(_root, "no-such-vault"))), _root);
        Assert.Null(s.Mirror.DataDir);
        Assert.False(s.DevCoreEnvironment.ContainsKey(TraySettings.DataDirKey));
        Assert.Empty(s.Problems);
        Assert.Contains(TraySettings.NoDevDataDirText, s.StartProblems());
    }

    [Fact]
    public void Mirror_target_is_read_from_dotenv_after_the_environment()
    {
        var vault = Path.Combine(_root, "vault");
        Directory.CreateDirectory(vault);
        File.WriteAllText(Path.Combine(_root, ".env"), $"SHADOW_MIRROR_TARGET=live\nSHADOW_VAULT_DIR={vault}\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(), _root);
        Assert.Equal(MirrorTargetKind.Live, s.Mirror.Kind);

        var s2 = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_MIRROR_TARGET", "rehearsal")), _root);
        Assert.Equal(MirrorTargetKind.Rehearsal, s2.Mirror.Kind);
        Assert.Equal(Path.Combine(_root, "lad", "ShadowAssistant", "mirror-rehearsal", "data"), s2.Mirror.DataDir);
    }

    [Theory]
    [InlineData("0")]
    [InlineData("900")]
    [InlineData("1023")]
    [InlineData("70000")]
    [InlineData("abc")]
    public void Invalid_dev_core_port_falls_back_with_a_warning(string value)
    {
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DEV_CORE_PORT", value)), _root);
        Assert.Equal(8710, s.DevCorePort);
        Assert.Contains(s.Warnings, w => w.Contains("SHADOW_DEV_CORE_PORT") && w.Contains("8710"));
        Assert.Empty(s.Problems);
    }

    [Fact]
    public void Dev_core_port_1024_is_the_lowest_taken()
    {
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DEV_CORE_PORT", "1024")), _root);
        Assert.Equal(1024, s.DevCorePort);
        Assert.Empty(s.Warnings);
    }

    [Fact]
    public void A_valid_dev_core_port_with_spaces_or_a_leading_zero_is_no_warning()
    {
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_DEV_CORE_PORT", " 08711 ")), _root);
        Assert.Equal(8711, s.DevCorePort);
        Assert.Empty(s.Warnings);
    }

    [Fact]
    public void Shadow_env_file_replaces_the_repo_env()
    {
        var alt = Path.Combine(_root, "alt.env");
        File.WriteAllText(alt, "SHADOW_DEV_CORE_PORT=9123\n");
        File.WriteAllText(Path.Combine(_root, ".env"), "SHADOW_DEV_CORE_PORT=9800\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_ENV_FILE", alt)), _root);
        Assert.Equal(9123, s.CoreBaseUrl.Port);
        Assert.Equal(alt, s.EnvFile);
    }

    [Theory]
    [InlineData(null, 8700)]
    [InlineData("", 8700)]
    [InlineData(" 8800 ", 8800)]
    [InlineData("0", 8700)]
    [InlineData("70000", 8700)]
    [InlineData("-1", 8700)]
    [InlineData("12ab", 8700)]
    public void Ports_fall_back_to_the_default(string? value, int expected)
    {
        Assert.Equal(expected, TraySettings.ParsePort(value, 8700));
    }

    // --- Pi UI address (T16.1) ---------------------------------------------

    [Fact]
    public void Pi_ui_address_is_unset_by_default_with_a_hint()
    {
        var s = TraySettings.Resolve(["--repo-root", _root], Env(), _root);
        Assert.Null(s.PiUiUrl);
        Assert.Equal(TraySettings.PiUiUnsetText, s.PiUiProblem);
    }

    [Fact]
    public void Pi_ui_address_comes_from_dotenv_with_environment_winning()
    {
        File.WriteAllText(Path.Combine(_root, ".env"), "SHADOW_PI_UI_URL=https://pi.example:8443/\n");
        var s = TraySettings.Resolve(["--repo-root", _root], Env(), _root);
        Assert.Equal(new Uri("https://pi.example:8443/"), s.PiUiUrl);
        Assert.Null(s.PiUiProblem);

        var s2 = TraySettings.Resolve(["--repo-root", _root], Env(("SHADOW_PI_UI_URL", "https://other.example:9443/")), _root);
        Assert.Equal(new Uri("https://other.example:9443/"), s2.PiUiUrl);
    }

    [Theory]
    [InlineData("https://pi.example:8443/")]
    [InlineData(" https://pi.example:8443 ")]
    [InlineData("https://192.0.2.10:8443/ui/")]
    [InlineData("HTTPS://Pi.Example:8443/")]
    public void Pi_ui_address_accepts_https(string value)
    {
        Assert.NotNull(TraySettings.ParsePiUiUrl(value, out var problem));
        Assert.Null(problem);
    }

    [Theory]
    [InlineData("http://pi.example:8443/")]
    [InlineData("file:///C:/x.html")]
    [InlineData("javascript:alert(1)")]
    [InlineData("pi.example:8443")]
    [InlineData("/relative")]
    [InlineData("https://user:pw@pi.example:8443/")]
    [InlineData("https://pi.example:8443/#dev")]
    [InlineData("not a url")]
    [InlineData("https://")]
    public void Pi_ui_address_refuses_anything_but_plain_https(string value)
    {
        Assert.Null(TraySettings.ParsePiUiUrl(value, out var problem));
        Assert.Equal(TraySettings.PiUiInvalidText, problem);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("   ")]
    public void Pi_ui_address_empty_is_unset(string? value)
    {
        Assert.Null(TraySettings.ParsePiUiUrl(value, out var problem));
        Assert.Equal(TraySettings.PiUiUnsetText, problem);
    }
}

public class DotEnvTests
{
    [Fact]
    public void Parses_keys_comments_quotes_and_export()
    {
        var d = DotEnv.Parse("""
            # comment
            CORE_PORT=8800
            export CORE_HOST = 0.0.0.0
            EMPTY=
            QUOTED="a # not a comment"
            SINGLE='x y'
            INLINE=value # comment
            NOEQUALS
            =novalue
            NL="a\nb"
            """);
        Assert.Equal("8800", d["CORE_PORT"]);
        Assert.Equal("0.0.0.0", d["CORE_HOST"]);
        Assert.Equal("", d["EMPTY"]);
        Assert.Equal("a # not a comment", d["QUOTED"]);
        Assert.Equal("x y", d["SINGLE"]);
        Assert.Equal("value", d["INLINE"]);
        Assert.Equal("a\nb", d["NL"]);
        Assert.False(d.ContainsKey("NOEQUALS"));
        Assert.Equal(7, d.Count);
    }

    [Fact]
    public void Missing_file_gives_an_empty_set()
    {
        Assert.Empty(DotEnv.Load(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"), ".env")));
    }
}
