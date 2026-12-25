using System.Diagnostics;

namespace ShadowTray;

/// <summary>
/// Tells the user once when the microphone gives nothing: neither audio nor an error (T95.2). An antivirus that asks about
/// every new program does that: until its window is answered, Windows' audio waits, for all programs, and over a fullscreen
/// program the window is not seen. Counted in ticks of the UI timer, so the time the PC sleeps does not count. UI thread.
/// </summary>
public sealed class MicrophoneNotice
{
    /// <summary>
    /// About as many seconds. A microphone opens in one or two; <see cref="WakeService"/> itself gives a silent one up after
    /// 5 s and opens it again 5 s later, and that second try gets a moment too.
    /// </summary>
    public const int Ticks = 12;

    private long _heard;
    private int _waited;
    private bool _told;

    /// <summary>Called every second.</summary>
    /// <param name="waiting"><see cref="WakeService.WaitingForAudio"/>.</param>
    /// <param name="heard"><see cref="WakeService.Heard"/>.</param>
    /// <returns>Whether to tell the user now. Not again before there was audio.</returns>
    public bool Tick(bool waiting, long heard)
    {
        if (heard != _heard)
        {
            _heard = heard;
            _told = false;
            _waited = 0;
            return false;
        }
        _waited = waiting ? _waited + 1 : 0;
        if (_told || _waited < Ticks) return false;
        return _told = true;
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
