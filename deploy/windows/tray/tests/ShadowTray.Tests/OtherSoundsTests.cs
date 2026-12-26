using System.Diagnostics;
using Xunit;

namespace ShadowTray.Tests;

public sealed class OtherSoundsTests : IDisposable
{
    private sealed class Session(string id, float volume, string? instance = null) : ISoundSession
    {
        public string Id => id;
        public string Instance => instance ?? id + "%1";
        public volatile float Now = volume;
        public Action? OnSet;
        public volatile bool Broken;
        /// <summary>How many of the next reads fail.</summary>
        public volatile int Failing;
        /// <summary>How often it was turned down.</summary>
        public volatile int Lowered;
        public float Volume
        {
            get => Broken || (Failing > 0 && Failing-- > 0) ? throw new UnauthorizedAccessException("refused") : Now;
            set
            {
                OnSet?.Invoke();
                if (value < Now) Lowered++;
                Now = value;
            }
        }
    }

    private sealed class Sessions : ISoundSessions
    {
        public volatile Session[] Here = [], Silent = [];
        public volatile Exception? Broken;
        public IReadOnlyList<ISoundSession> Playing() => Broken is { } e ? throw e : Here;
        public IReadOnlyList<ISoundSession> All() => Broken is { } e ? throw e : [.. Here, .. Silent];
    }

    private readonly string _dir = Directory.CreateTempSubdirectory("other-sounds").FullName;
    private readonly Sessions _sessions = new();
    private readonly List<string> _log = [];

    private string File => Path.Combine(_dir, "lowered.json");

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    private OtherSounds Start(TimeSpan? longest = null, TimeSpan? look = null) => new(_sessions, File, line => { lock (_log) _log.Add(line); }, longest, look ?? TimeSpan.FromMilliseconds(20));

    private static void Until(Func<bool> done)
    {
        for (var clock = Stopwatch.StartNew(); !done(); Thread.Sleep(5)) Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30));
    }

    private static bool Is(float volume, Session s) => Math.Abs(s.Now - volume) < 0.0001f;

    private static float Down(float volume) => volume * OtherSounds.Factor;

    /// <summary>Without those of the file: another program may hold it for a moment, and it is written again.</summary>
    private string[] Warnings()
    {
        lock (_log) return [.. _log.Where(l => !l.Contains("could not write"))];
    }

    /// <summary>Whether the file names a program; read so that the tray can replace it meanwhile.</summary>
    private bool Saved()
    {
        while (true)
        {
            try
            {
                using var file = new FileStream(File, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                return new StreamReader(file).ReadToEnd() is not "[]";
            }
            catch (FileNotFoundException)
            {
                return false;
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                Thread.Sleep(1);
            }
        }
    }

    [Fact]
    public void Writes_the_file_again_when_another_program_held_it()
    {
        Session film = new("film", 0.8f);
        _sessions.Here = [film];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), film));
        using (new FileStream(File, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            sounds.Low = false;
            Until(() => { lock (_log) return Is(0.8f, film) && _log.Count > 0; });
        }
        Until(() => !Saved());
    }

    [Fact]
    public void Turns_down_what_plays_and_back_again()
    {
        Session film = new("film", 0.8f), music = new("music", 0.5f), off = new("off", 0f), silent = new("silent", 1f);
        _sessions.Here = [film, music, off];
        _sessions.Silent = [silent];
        // In the file before it is turned down.
        film.OnSet = () => Assert.True(Saved());
        using var sounds = Start();
        for (var i = 0; i < 3; i++)
        {
            sounds.Low = true;
            Until(() => Is(Down(0.8f), film) && Is(Down(0.5f), music));
            Assert.True(Is(0, off) && Is(1, silent));
            sounds.Low = false;
            Until(() => Is(0.8f, film) && Is(0.5f, music) && !Saved());
        }
        Assert.Empty(Warnings());
    }

    [Fact]
    public void Leaves_a_volume_the_user_changed_meanwhile()
    {
        Session film = new("film", 0.8f), music = new("music", 0.5f);
        _sessions.Here = [film, music];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.5f), music));
        film.Now = 0.4f;
        sounds.Low = false;
        Until(() => Is(0.5f, music) && !Saved());
        Assert.True(Is(0.4f, film));
    }

    [Fact]
    public void Puts_back_what_the_last_tray_left_low()
    {
        var film = new Session("film", Down(0.8f), "film%2");
        System.IO.File.WriteAllText(File, $$"""[{"id":"film","instance":"film%1","from":0.8,"to":{{Down(0.8f).ToString(System.Globalization.CultureInfo.InvariantCulture)}}}]""");
        using var sounds = Start();
        Thread.Sleep(50);
        // It starts later, with the volume Windows kept.
        _sessions.Here = [film];
        Until(() => Is(0.8f, film) && !Saved());
    }

    [Fact]
    public void Puts_back_a_program_that_ended_meanwhile_when_it_is_there_again()
    {
        _sessions.Here = [new Session("film", 0.8f)];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), _sessions.Here[0]));
        _sessions.Here = [];
        sounds.Low = false;
        var again = new Session("film", Down(0.8f), "film%2");
        _sessions.Silent = [again];
        Until(() => Is(0.8f, again) && !Saved());
    }

    [Fact]
    public void Is_not_low_for_ever_nor_after_the_end()
    {
        var film = new Session("film", 0.8f);
        _sessions.Here = [film];
        using (var sounds = Start(TimeSpan.FromMilliseconds(50)))
        {
            sounds.Low = true;
            Until(() => film.Lowered == 1 && Is(0.8f, film) && !Saved());
            Thread.Sleep(100);
            Assert.Equal(1, film.Lowered);
            // The next time as always, however short it was off.
            sounds.Low = false;
            sounds.Low = true;
            Until(() => film.Lowered == 2 && Is(0.8f, film) && !Saved());
        }
        using (var sounds = Start())
        {
            sounds.Low = true;
            Until(() => Is(Down(0.8f), film));
        }
        Assert.True(Is(0.8f, film));
    }

    [Fact]
    public void Looks_on_for_a_program_after_the_longest_time_too()
    {
        var film = new Session("film", 0.8f);
        _sessions.Here = [film];
        film.OnSet = () => film.Broken = true;
        using var sounds = Start(TimeSpan.FromMilliseconds(50));
        sounds.Low = true;
        Until(() => film.Lowered == 1);
        Thread.Sleep(150);
        Assert.True(Is(Down(0.8f), film));
        film.OnSet = null;
        film.Broken = false;
        Until(() => Is(0.8f, film) && !Saved());
    }

    [Fact]
    public void Knows_the_sessions_of_one_program_apart()
    {
        Session loud = new("film", 0.8f, "film%1"), low = new("film", 0.4f, "film%2");
        _sessions.Here = [loud, low];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), loud) && Is(Down(0.4f), low));
        // One ends, one starts as Windows kept it, one was never low.
        Session started = new("film", Down(0.4f), "film%3"), other = new("film", 0.8f, "film%4");
        _sessions.Here = [other, started, low];
        sounds.Low = false;
        Until(() => Is(0.4f, started) && Is(0.4f, low));
        // The one that ended is not forgotten.
        Thread.Sleep(100);
        Assert.True(Saved() && Is(0.8f, other));
        var again = new Session("film", Down(0.8f), "film%5");
        _sessions.Here = [again];
        Until(() => Is(0.8f, again) && !Saved());
    }

    [Fact]
    public void One_program_that_fails_does_not_keep_the_others_low()
    {
        Session broken = new("broken", 0.8f), film = new("film", 0.5f);
        _sessions.Here = [broken, film];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), broken) && Is(Down(0.5f), film));
        broken.Broken = true;
        sounds.Low = false;
        Until(() => Is(0.5f, film));
        broken.Broken = false;
        Until(() => Is(0.8f, broken) && !Saved());
        Assert.Contains("refused", Assert.Single(Warnings()));
    }

    [Fact]
    public void Does_not_take_the_low_volume_for_the_one_from_before()
    {
        Session film = new("film", 0.8f), music = new("music", 0.5f);
        _sessions.Here = [film, music];
        // It is looked at only after a change.
        using var sounds = Start(look: TimeSpan.FromMinutes(5));
        sounds.Low = true;
        Until(() => Is(Down(0.8f), film) && Is(Down(0.5f), music));
        // Neither after this nor before the next time does it come back.
        film.Failing = 2;
        sounds.Low = false;
        Until(() => Is(0.5f, music) && film.Failing == 1);
        sounds.Low = true;
        Until(() => Is(Down(0.5f), music));
        Assert.Equal((0, 1), (film.Failing, film.Lowered));
        sounds.Low = false;
        Until(() => Is(0.8f, film) && Is(0.5f, music) && !Saved());
    }

    [Fact]
    public void Turns_nothing_down_before_the_file_from_the_last_time_is_read()
    {
        Session film = new("film", Down(0.8f)), music = new("music", 0.5f);
        System.IO.File.WriteAllText(File, $$"""[{"id":"film","instance":"film%1","from":0.8,"to":{{Down(0.8f).ToString(System.Globalization.CultureInfo.InvariantCulture)}}}]""");
        _sessions.Here = [film, music];
        using var held = new FileStream(File, FileMode.Open, FileAccess.Read, FileShare.None);
        using var sounds = Start();
        sounds.Low = true;
        Until(() => { lock (_log) return _log.Count > 0; });
        Thread.Sleep(50);
        Assert.True(Is(0.5f, music) && Is(Down(0.8f), film));
        held.Dispose();
        Until(() => Is(Down(0.5f), music));
        sounds.Low = false;
        Until(() => Is(0.5f, music) && Is(0.8f, film) && !Saved());
    }

    [Fact]
    public async Task Ends_in_time_when_the_audio_hangs()
    {
        using var hang = new ManualResetEventSlim();
        var film = new Session("film", 0.8f) { OnSet = hang.Wait };
        _sessions.Here = [film];
        var sounds = Start();
        sounds.Low = true;
        Until(Saved);
        await Task.Run(sounds.Dispose).WaitAsync(TimeSpan.FromSeconds(30));
        // It is in the file for the next start.
        Assert.True(Saved());
        hang.Set();
        Until(() => film.Lowered == 1 && Is(0.8f, film) && !Saved());
    }

    [Fact]
    public void Goes_on_after_an_error_of_the_driver()
    {
        var film = new Session("film", 0.8f);
        _sessions.Here = [film];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), film));
        _sessions.Broken = new InvalidOperationException("driver");
        sounds.Low = false;
        Until(() => { lock (_log) return _log.Count > 0; });
        Thread.Sleep(100);
        _sessions.Broken = null;
        Until(() => Is(0.8f, film) && !Saved());
        Assert.Contains("driver", Assert.Single(Warnings()));
    }

    [Fact]
    public void A_broken_file_is_no_problem()
    {
        System.IO.File.WriteAllText(File, "{");
        var film = new Session("film", 0.8f);
        _sessions.Here = [film];
        using var sounds = Start();
        sounds.Low = true;
        Until(() => Is(Down(0.8f), film));
        Assert.Single(Warnings());
    }
}
