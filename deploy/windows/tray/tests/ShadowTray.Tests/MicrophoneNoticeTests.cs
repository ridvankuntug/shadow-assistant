using ShadowTray;

namespace ShadowTray.Tests;

public sealed class MicrophoneNoticeTests
{
    private readonly MicrophoneNotice _notice = new();
    private long _heard, _pageHeard;

    /// <returns>How often it told the user.</returns>
    private int Seconds(int count, bool waiting = true, bool audio = false)
    {
        var told = 0;
        for (var i = 0; i < count; i++)
        {
            if (audio) _heard += 20;
            if (_notice.Tick((waiting, _heard), (false, _pageHeard))) told++;
        }
        return told;
    }

    /// <summary>The tray's listening and the page's recording: null: off, false: neither audio nor an error, true: audio.</summary>
    private int Both(int count, bool? wake, bool? page)
    {
        var told = 0;
        for (var i = 0; i < count; i++)
        {
            if (wake == true) _heard++;
            if (page == true) _pageHeard++;
            if (_notice.Tick((wake == false, _heard), (page == false, _pageHeard))) told++;
        }
        return told;
    }

    [Theory]
    [InlineData(null)]
    [InlineData(true)] // the tray goes on hearing while the page records
    public void The_pages_recording_tells_once_too(bool? wake)
    {
        Assert.Equal(0, Both(MicrophoneNotice.Ticks - 1, wake, page: false));
        Assert.Equal(1, Both(1, wake, page: false));
        Assert.Equal(0, Both(1000, wake, page: false));
        // The next recording, still nothing: it was said.
        Assert.Equal(0, Both(5, wake, page: null));
        Assert.Equal(0, Both(1000, wake, page: false));
        Assert.Equal(0, Both(1, wake, page: true));
        Assert.Equal(1, Both(1000, wake, page: false));
    }

    [Fact]
    public void One_balloon_when_both_wait()
    {
        Assert.Equal(1, Both(1000, wake: false, page: false));
        // Answered: one of them has audio a moment before the other.
        Assert.Equal(0, Both(5, wake: true, page: false));
        Assert.Equal(0, Both(5, wake: true, page: true));
        // The page's recording begins while the tray waits already.
        Assert.Equal(0, Both(5, wake: false, page: null));
        Assert.Equal(1, Both(1000, wake: false, page: false));
    }

    [Fact]
    public void Audio_of_the_tray_after_its_own_balloon_counts_for_the_page()
    {
        Assert.Equal(1, Both(1000, wake: false, page: null));
        Assert.Equal(0, Both(1000, wake: true, page: null));
        Assert.Equal(1, Both(1000, wake: true, page: false));
        // And a balloon for the page does not use up the tray's.
        Assert.Equal(1, Both(1000, wake: false, page: null));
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
