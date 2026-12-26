using System.Diagnostics;

namespace ShadowTray;

/// <summary>
/// Tells the user once when the microphone gives nothing: neither audio nor an error (T95.2). An antivirus that asks about
/// every new program does that: until its window is answered, Windows' audio waits, for all programs, and over a fullscreen
/// program the window is not seen. The tray's own listening and the recording of the mini window's page are counted each
/// for itself (one may get audio while the other gets none) but share the balloon. Counted in ticks of the UI timer, so the time the PC sleeps does not count. UI thread.
/// </summary>
public sealed class MicrophoneNotice
{
    /// <summary>
    /// About as many seconds. A microphone opens in one or two; <see cref="WakeService"/> itself gives a silent one up after
    /// 5 s and opens it again 5 s later, and that second try gets a moment too.
    /// </summary>
    public const int Ticks = 12;

    private sealed class Use
    {
        public long Heard;
        public int Waited;
        /// <summary>A balloon was shown since this use last had audio: the use that was silent then.</summary>
        public Use? Told;
    }

    private readonly Use _wake = new(), _page = new();

    /// <summary>Called every second.</summary>
    /// <param name="wake"><see cref="WakeService.WaitingForAudio"/> and <see cref="WakeService.Heard"/>.</param>
    /// <param name="page"><see cref="MiniTalk.WaitingForAudio"/> and <see cref="MiniTalk.Heard"/>.</param>
    /// <returns>Whether to tell the user now. Not again before there was audio.</returns>
    public bool Tick((bool Waiting, long Heard) wake, (bool Waiting, long Heard) page)
    {
        Count(_wake, wake.Waiting, wake.Heard);
        Count(_page, page.Waiting, page.Heard);
        var silent = Due(_wake) ? _wake : Due(_page) ? _page : null;
        if (silent is null) return false;
        // For both: the other one may wait for the same window.
        _wake.Told ??= silent;
        _page.Told ??= silent;
        return true;
    }

    private static bool Due(Use use) => use.Told is null && use.Waited >= Ticks;

    private void Count(Use use, bool waiting, long heard)
    {
        if (heard == use.Heard)
        {
            use.Waited = waiting ? use.Waited + 1 : 0;
            return;
        }
        use.Heard = heard;
        use.Waited = 0;
        // What this use's balloon was about is over, so for the other one too; that one may need a moment more.
        var other = use == _wake ? _page : _wake;
        if (other.Told == use)
        {
            other.Told = null;
            other.Waited = 0;
        }
        use.Told = null;
    }

    public static string Text(bool norton) =>
        $"Mikrofon açılamıyor. {(norton ? "Norton" : "Bir güvenlik programı")} bir izin penceresi açmış olabilir; tam ekrandaysan çıkıp bak.";

    /// <summary>Whether Norton's service runs; false as well when Windows does not say.</summary>
    public static bool NortonRuns()
    {
        try
        {
            var found = Process.GetProcessesByName("NortonSvc");
            foreach (var p in found) p.Dispose();
            return found.Length > 0;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }
}
