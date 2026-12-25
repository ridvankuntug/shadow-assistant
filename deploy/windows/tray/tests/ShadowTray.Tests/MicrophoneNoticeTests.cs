using ShadowTray;

namespace ShadowTray.Tests;

public sealed class MicrophoneNoticeTests
{
    private readonly MicrophoneNotice _notice = new();
    private long _heard;

    /// <returns>How often it told the user.</returns>
    private int Seconds(int count, bool waiting = true, bool audio = false)
    {
        var told = 0;
        for (var i = 0; i < count; i++)
        {
            if (audio) _heard += 20;
            if (_notice.Tick(waiting, _heard)) told++;
        }
        return told;
    }

    [Fact]
    public void Tells_once_and_again_only_after_there_was_audio()
    {
        Assert.Equal(0, Seconds(MicrophoneNotice.Ticks - 1));
        Assert.Equal(1, Seconds(1));
        Assert.Equal(0, Seconds(1000));
        // Closed and opened again, still nothing: it was said.
        Assert.Equal(0, Seconds(5, waiting: false));
        Assert.Equal(0, Seconds(1000));
        Assert.Equal(0, Seconds(1, audio: true));
        Assert.Equal(1, Seconds(1000));
    }

    [Fact]
    public void Says_nothing_while_there_is_audio_or_none_is_expected()
    {
        Assert.Equal(0, Seconds(1000, audio: true));
        Assert.Equal(0, Seconds(1000, waiting: false));
        // Short waits do not add up.
        for (var i = 0; i < 5; i++)
        {
            Assert.Equal(0, Seconds(MicrophoneNotice.Ticks - 1));
            Assert.Equal(0, Seconds(1, waiting: i % 2 == 0, audio: i % 2 == 0));
        }
    }

    [Fact]
    public void Names_Norton_only_where_it_is()
    {
        Assert.StartsWith("Mikrofon açılamıyor. Norton bir izin penceresi", MicrophoneNotice.Text(norton: true));
        Assert.DoesNotContain("Norton", MicrophoneNotice.Text(norton: false));
    }
}
