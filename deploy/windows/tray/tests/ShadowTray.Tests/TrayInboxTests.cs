using System.Net;
using System.Net.Sockets;
using System.Text;
using Shadow.Pipe;
using ShadowTray;

namespace ShadowTray.Tests;

/// <summary>
/// Counts in the tray (docs/13 §1.8, §3.3; T16.1, T16.5): from the service's <c>core_status</c>,
/// numbers only, items that open the Pi's UI at their hash, stale counts marked, not reset.
/// </summary>
public class TrayInboxTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 5, 12, 0, 0, TimeSpan.Zero);

    private static PipeCoreStatus Core(int dev, int notifications, int pc = 0, bool unavailable = false, bool stale = false) =>
        new("0.2.1", [new CoreServiceStatus("home-assistant", "ok", 1)], new CoreInbox(dev, notifications, unavailable, pc), stale);

    private static AgentPipeStatus Connected() => new(AgentPipeState.Connected, LinkPi.Connected, LinkTarget.Pi, ServiceVersion: "0.2.1");

    private static TrayStatus Eval(AgentPipeStatus pipe, PipeCoreStatus? core) =>
        TrayStatusEvaluator.Evaluate(new TrayInput { Pipe = pipe, Core = core, Now = Now });

    // --- counts ------------------------------------------------------------

    [Fact]
    public void Counts_come_from_core_status_including_permissions()
    {
        var c = TrayCounts.From(Core(2, 1, pc: 3), current: true);
        Assert.Equal(new TrayCounts(2, 1, false, 3, false), c);
        Assert.Null(TrayCounts.From(null, current: true));
    }

    [Fact]
    public void Counts_are_stale_when_the_service_says_so_or_the_channel_is_not_up()
    {
        Assert.True(TrayCounts.From(Core(1, 1, stale: true), current: true)!.Stale);
        Assert.True(TrayCounts.From(Core(1, 1), current: false)!.Stale);
    }

    [Fact]
    public void Status_carries_the_counts_and_a_dot_only_for_unread_notifications()
    {
        var some = Eval(Connected(), Core(4, 2));
        Assert.Equal(new TrayCounts(4, 2, false, 0, false), some.Counts);
        Assert.True(some.NotificationDot);

        var devOnly = Eval(Connected(), Core(4, 0));
        Assert.False(devOnly.NotificationDot);

        var unreadable = Eval(Connected(), Core(0, 0, unavailable: true));
        Assert.True(unreadable.NotificationDot);
        Assert.Contains("bildirimler okunamadı", unreadable.Tooltip);
    }

    [Fact]
    public void Without_a_core_status_there_are_no_counts_or_dot()
    {
        var s = Eval(Connected(), null);
        Assert.Null(s.Counts);
        Assert.False(s.NotificationDot);
    }

    [Fact]
    public void Last_counts_stay_visible_but_stale_while_the_pi_or_the_service_is_down()
    {
        var pi = Eval(new AgentPipeStatus(AgentPipeState.PiUnreachable, LinkPi.Connecting, LinkTarget.Pi), Core(1, 2, stale: true));
        Assert.True(pi.Counts!.Stale);
        Assert.Contains(TrayStatusEvaluator.StaleLine, pi.Lines);

        var down = Eval(AgentPipeStatus.Down("service pipe closed"), Core(1, 2, stale: true));
        Assert.Equal(2, down.Counts!.Notifications);
        Assert.True(down.Counts.Stale);
    }

    [Fact]
    public void Every_icon_has_a_dot_variant_that_differs()
    {
        using var icons = new TrayIcons(16);
        foreach (var colour in Enum.GetValues<TrayColour>())
        foreach (var gameMode in new[] { false, true })
        {
            using var plain = icons[colour, gameMode, false].ToBitmap();
            using var dotted = icons[colour, gameMode, true].ToBitmap();
            // The dot sits in the top-right corner.
            Assert.NotEqual(plain.GetPixel(12, 3), dotted.GetPixel(12, 3));
        }
    }

    // --- menu --------------------------------------------------------------

    [Fact]
    public void Menu_texts_show_the_counts_when_known()
    {
        var c = new TrayCounts(3, 0, false, 2, false);
        Assert.Equal("Geliştirme (3)", TrayInbox.DevMenuText(c));
        Assert.Equal("Bildirimler (0)", TrayInbox.NotificationsMenuText(c));
        Assert.Equal("İzinler (2)", TrayInbox.PermissionsMenuText(c));
        Assert.Equal("Geliştirme", TrayInbox.DevMenuText(null));
        Assert.Equal("Bildirimler", TrayInbox.NotificationsMenuText(null));
        Assert.Equal("İzinler", TrayInbox.PermissionsMenuText(null));
    }

    [Fact]
    public void Stale_counts_are_marked_not_reset()
    {
        var c = new TrayCounts(3, 1, false, 2, true);
        Assert.Equal("Geliştirme (3, güncel değil)", TrayInbox.DevMenuText(c));
        Assert.Equal("Bildirimler (1, güncel değil)", TrayInbox.NotificationsMenuText(c));
        Assert.Equal("İzinler (2, güncel değil)", TrayInbox.PermissionsMenuText(c));
    }

    [Fact]
    public void Unreadable_notifications_read_with_an_exclamation_mark()
    {
        var c = new TrayCounts(0, 5, true, 0, false);
        Assert.Equal("Bildirimler (!)", TrayInbox.NotificationsMenuText(c));
        Assert.Equal(TrayInbox.UnavailableText, TrayInbox.NotificationsProblemText(c));
        Assert.Null(TrayInbox.NotificationsProblemText(new TrayCounts(0, 5, false, 0, false)));
    }

    [Fact]
    public void Development_mode_marks_the_count_items_and_keeps_the_counts()
    {
        var c = new TrayCounts(3, 1, false, 2, false);
        Assert.Equal("Geliştirme (3) (geliştirme)", TrayInbox.DevMenuText(c, development: true));
        Assert.Equal("Bildirimler (1) (geliştirme)", TrayInbox.NotificationsMenuText(c, development: true));
        Assert.Equal("İzinler (2) (geliştirme)", TrayInbox.PermissionsMenuText(c, development: true));
        Assert.Equal("Geliştirme (geliştirme)", TrayInbox.DevMenuText(null, development: true));
        Assert.Equal("Bildirimler (!) (geliştirme)", TrayInbox.NotificationsMenuText(new TrayCounts(0, 5, true, 0, false), development: true));
        Assert.Equal("İzinler (2, güncel değil) (geliştirme)", TrayInbox.PermissionsMenuText(c with { Stale = true }, development: true));
        // Off: unchanged texts.
        Assert.Equal("Geliştirme (3)", TrayInbox.DevMenuText(c, development: false));
    }

    [Fact]
    public void Item_tooltip_names_development_mode_and_the_notifications_problem()
    {
        Assert.Equal("", TrayInbox.ItemToolTip(null, development: false));
        Assert.Equal(TrayInbox.DevelopmentToolTip, TrayInbox.ItemToolTip(null, development: true));
        Assert.Equal(TrayInbox.UnavailableText, TrayInbox.ItemToolTip(TrayInbox.UnavailableText, development: false));
        Assert.Equal(TrayInbox.UnavailableText + "; " + TrayInbox.DevelopmentToolTip,
            TrayInbox.ItemToolTip(TrayInbox.UnavailableText, development: true));
        Assert.Contains("Pi arayüzünü açar", TrayInbox.DevelopmentToolTip);
    }

    [Fact]
    public void Menu_items_open_the_pi_ui_at_their_hash()
    {
        var ui = new Uri("https://pi.example:8443/");
        Assert.Equal("https://pi.example:8443/#dev", TrayInbox.UiUrl(ui, TrayInbox.DevHash));
        Assert.Equal("https://pi.example:8443/#notifications", TrayInbox.UiUrl(ui, TrayInbox.NotificationsHash));
        Assert.Equal("https://pi.example:8443/#permissions", TrayInbox.UiUrl(ui, TrayInbox.PermissionsHash));
        Assert.Equal("https://pi.example:8443/", TrayInbox.UiUrl(ui, null));
    }

    // --- balloon -----------------------------------------------------------

    [Fact]
    public void Development_and_permission_counts_never_show_a_balloon()
    {
        var b = new NotificationBalloon();
        Assert.Null(b.Observe(new TrayCounts(0, 0, false, 0, false)));
        Assert.Null(b.Observe(new TrayCounts(5, 0, false, 0, false)));
        Assert.Null(b.Observe(new TrayCounts(9, 0, false, 7, false)));
    }

    [Fact]
    public void A_rise_in_unread_notifications_shows_one_balloon_with_the_rise()
    {
        var b = new NotificationBalloon();
        Assert.Null(b.Observe(new TrayCounts(0, 2, false, 0, false)));   // baseline: already unread at start
        Assert.Equal("1 yeni bildirim", b.Observe(new TrayCounts(0, 3, false, 0, false)));
        Assert.Null(b.Observe(new TrayCounts(0, 3, false, 0, false)));   // same count: once only
        Assert.Null(b.Observe(new TrayCounts(0, 1, false, 0, false)));   // read: lowers the baseline
        Assert.Equal("2 yeni bildirim", b.Observe(new TrayCounts(0, 3, false, 0, false)));
    }

    [Fact]
    public void Missing_stale_or_unreadable_counts_keep_the_baseline()
    {
        var b = new NotificationBalloon();
        Assert.Null(b.Observe(new TrayCounts(0, 2, false, 0, false)));
        Assert.Null(b.Observe(null));                                    // no core_status
        Assert.Null(b.Observe(new TrayCounts(0, 9, false, 0, true)));    // stale: not a rise
        Assert.Null(b.Observe(new TrayCounts(0, 9, true, 0, false)));    // unreadable: not a rise
        Assert.Null(b.Observe(new TrayCounts(0, 2, false, 0, false)));   // back with the same items
        Assert.Equal("1 yeni bildirim", b.Observe(new TrayCounts(0, 3, false, 0, false)));
    }

    [Fact]
    public void Reset_makes_the_next_count_a_baseline_again()
    {
        var b = new NotificationBalloon();
        Assert.Null(b.Observe(new TrayCounts(0, 1, false, 0, false)));
        b.Reset();
        Assert.Null(b.Observe(new TrayCounts(0, 5, false, 0, false)));   // another Core's count: baseline only
        Assert.Equal("1 yeni bildirim", b.Observe(new TrayCounts(0, 6, false, 0, false)));
    }

    // --- no token ----------------------------------------------------------

    [Fact]
    public void Settings_have_no_token()
    {
        // The tray reads only non-secret .env keys; the counts need none.
        Assert.DoesNotContain(typeof(TraySettings).GetProperties(),
            p => p.Name.Contains("Token", StringComparison.OrdinalIgnoreCase)
                 || p.Name.Contains("Secret", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task The_health_request_carries_no_credentials()
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        try
        {
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            using var probe = new HttpCoreHealthProbe(new Uri($"http://127.0.0.1:{port}/"), TimeSpan.FromSeconds(5));
            var check = probe.CheckAsync(CancellationToken.None);

            using var client = await listener.AcceptTcpClientAsync();
            var stream = client.GetStream();
            var request = new StringBuilder();
            var buffer = new byte[4096];
            while (!request.ToString().Contains("\r\n\r\n"))
            {
                var n = await stream.ReadAsync(buffer);
                if (n == 0) break;
                request.Append(Encoding.ASCII.GetString(buffer, 0, n));
            }
            var body = """{"status":"ok","services":[],"inbox":{"dev":1,"notifications":0}}""";
            var response = $"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n{body}";
            await stream.WriteAsync(Encoding.ASCII.GetBytes(response));

            var health = await check;
            Assert.True(health.Reachable);
            var head = request.ToString();
            Assert.StartsWith("GET /health HTTP/1.1", head);
            Assert.DoesNotContain("authorization:", head, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("cookie:", head, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("token", head, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            listener.Stop();
        }
    }
}
