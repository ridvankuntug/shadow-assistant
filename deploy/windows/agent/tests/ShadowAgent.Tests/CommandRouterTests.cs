using System.Security.Principal;
using ShadowAgent;

namespace ShadowAgent.Tests;

/// <summary>
/// Records power calls instead of making them. No test ever constructs
/// <see cref="WindowsPowerActions"/>: nothing here may sleep, shut down or restart the machine.
/// </summary>
internal sealed class FakePower : IPowerActions
{
    private readonly List<PowerAction> _calls = [];
    public Exception? Throw { get; set; }
    public IReadOnlyList<PowerAction> Calls { get { lock (_calls) return _calls.ToArray(); } }

    public void Run(PowerAction action)
    {
        lock (_calls) _calls.Add(action);
        if (Throw is not null) throw Throw;
    }
}

/// <summary>docs/13 §1.7 routing, §8.5 power rules and the 10 min requestId memory, without a tray.</summary>
public sealed class CommandRouterTests : IDisposable
{
    private readonly ManualTime _time = new();
    private readonly ListLogger _log = new();
    private readonly ListAudit _audit = new();
    private readonly FakePower _power = new();
    private readonly CancellationTokenSource _stop = new();
    private readonly FakeConsole _console = new(null);
    private readonly List<string> _byes = [];
    private readonly PowerController _controller;
    private readonly CommandRouter _router;

    public CommandRouterTests()
    {
        var tray = new TrayHub(new TrayHubOptions { Version = "0.2.57" }, _console, _time, _log);
        _controller = new PowerController(_power, _time, _log, _audit, _stop.Token)
        {
            SayBye = reason =>
            {
                lock (_byes) _byes.Add(reason);
                return Task.CompletedTask;
            },
        };
        _router = new CommandRouter(tray, _console, _controller, new RequestMemory(_time), _log, _audit);
    }

    public void Dispose() => _stop.Cancel();

    private static AgentInbound Frame(string requestId, string body) =>
        AgentFrames.Parse(body.Insert(1, $"\"type\":\"pc_request\",\"requestId\":\"{requestId}\","));

    private Task<PcReply> Send(string requestId, string body) => _router.HandleAsync(Frame(requestId, body), CancellationToken.None);

    [Fact]
    public async Task Power_answers_done_then_says_goodbye_and_runs_the_action_2_s_later()
    {
        var reply = await Send("r-1", """{"op":"run","action":"pc_restart"}""");
        Assert.Equal(PcReply.Done("r-1"), reply);
        await _time.WaitArmedAsync(PowerController.StartDelay);
        Assert.Empty(_power.Calls);
        Assert.Empty(_byes);
        _time.Advance(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([ByeReason.Restart], _byes);
        Assert.Equal([PowerAction.Restart], _power.Calls);
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.PowerAction && e.Message.Contains("pc_restart accepted") && e.Message.Contains("r-1"));
    }

    [Theory]
    [InlineData("pc_sleep", PowerAction.Sleep, "sleep")]
    [InlineData("pc_shutdown", PowerAction.Shutdown, "shutdown")]
    public async Task Each_power_action_maps_to_its_call_and_bye_reason(string action, PowerAction expected, string reason)
    {
        Assert.Equal("done", (await Send("r-1", $$"""{"op":"run","action":"{{action}}"}""")).Code);
        await _time.FireAsync(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([expected], _power.Calls);
        Assert.Equal([reason], _byes);
    }

    [Fact]
    public async Task A_second_power_action_within_60_s_is_rejected_and_runs_nothing()
    {
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_sleep"}""")).Code);
        await _time.FireAsync(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        _time.Advance(TimeSpan.FromSeconds(57)); // 59 s after the first
        var second = await Send("r-2", """{"op":"run","action":"pc_shutdown"}""");
        Assert.Equal(PcReply.Fail("r-2", "rejected"), second);
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.PowerAction && e.Message.Contains("pc_shutdown refused"));
        _time.Advance(TimeSpan.FromSeconds(1)); // 60 s: allowed again
        Assert.Equal("done", (await Send("r-3", """{"op":"run","action":"pc_shutdown"}""")).Code);
        await _time.FireAsync(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([PowerAction.Sleep, PowerAction.Shutdown], _power.Calls);
    }

    [Fact]
    public async Task A_repeated_requestId_gets_the_first_answer_and_runs_nothing()
    {
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_sleep"}""")).Code);
        // Even a different body: the id decides (docs/13 §1.7 "Duplicates").
        Assert.Equal(PcReply.Done("r-1"), await Send("r-1", """{"op":"run","action":"pc_shutdown"}"""));
        Assert.Equal(PcReply.Done("r-1"), await Send("r-1", """{"op":"run","action":"pc_sleep","params":{"force":true}}"""));
        await _time.FireAsync(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([PowerAction.Sleep], _power.Calls);
        Assert.Contains(_log.Lines, l => l.Contains("r-1 repeated"));
    }

    [Fact]
    public async Task A_rejected_request_is_remembered_too()
    {
        Assert.Equal("rejected", (await Send("r-1", """{"op":"run","action":"pc_sleep","params":{"force":true}}""")).Code);
        Assert.Equal("rejected", (await Send("r-1", """{"op":"run","action":"pc_sleep"}""")).Code);
        Assert.Single(_audit.Entries, e => e.Kind == AuditEvent.FrameRejected);
        await Task.Delay(50);
        Assert.DoesNotContain(PowerController.StartDelay, _time.Armed());
        Assert.Empty(_power.Calls);
    }

    [Fact]
    public async Task The_memory_forgets_an_id_after_10_minutes()
    {
        Assert.Equal("no_session", (await Send("r-1", """{"op":"apps"}""")).Code);
        _time.Advance(RequestMemory.Keep);
        // Forgotten: runs again (now a power action, accepted).
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_sleep"}""")).Code);
    }

    [Fact]
    public async Task The_memory_is_bounded_and_drops_the_oldest_first()
    {
        var memory = new RequestMemory(_time, capacity: 2);
        var runs = 0;
        Task<PcReply> Run(string id) => memory.Run(id, () => { runs++; return Task.FromResult(PcReply.Done(id)); }, out _);
        await Run("a");
        await Run("b");
        await Run("c"); // evicts "a"
        await Run("b"); // still known
        Assert.Equal(3, runs);
        await Run("a");
        Assert.Equal(4, runs);
    }

    [Fact]
    public async Task Without_a_tray_and_without_a_console_user_lock_is_already_locked_and_desktop_actions_are_no_session_at_once()
    {
        Assert.Null(_console.Session);
        Assert.Equal(new PcReply("r-1", true, "already_locked"), await Send("r-1", """{"op":"run","action":"pc_lock"}"""));
        Assert.Equal(PcReply.Fail("r-2", "no_session"), await Send("r-2", """{"op":"run","action":"pc_open_app","target":"steam"}"""));
        Assert.Equal(PcReply.Fail("r-3", "no_session"), await Send("r-3", """{"op":"games"}"""));
        Assert.Empty(_power.Calls);
    }

    [Fact]
    public async Task Without_a_tray_but_with_a_console_user_lock_fails_with_no_session()
    {
        // Signed in, tray not running: nothing locked the session, so no ok:true (T14.5a).
        _console.Session = new ConsoleSession(1, new SecurityIdentifier(WellKnownSidType.LocalServiceSid, null));
        Assert.Equal(PcReply.Fail("r-1", "no_session"), await Send("r-1", """{"op":"run","action":"pc_lock"}"""));
        Assert.Equal(PcReply.Fail("r-2", "no_session"), await Send("r-2", """{"op":"run","action":"pc_open_app","target":"steam"}"""));
        // The console is read per request: the user signs out, the next lock is already_locked.
        _console.Session = null;
        Assert.Equal(new PcReply("r-3", true, "already_locked"), await Send("r-3", """{"op":"run","action":"pc_lock"}"""));
        Assert.Empty(_power.Calls);
    }

    [Fact]
    public async Task Without_a_tray_an_unreadable_console_makes_lock_failed_not_already_locked()
    {
        var tray = new TrayHub(new TrayHubOptions { Version = "0.2.57" }, _console, _time, _log);
        var router = new CommandRouter(tray, new ThrowingConsole(), _controller, new RequestMemory(_time), _log, _audit);
        var reply = await router.HandleAsync(Frame("r-1", """{"op":"run","action":"pc_lock"}"""), CancellationToken.None);
        Assert.Equal(PcReply.Fail("r-1", "failed"), reply);
        Assert.Contains(_log.Lines, l => l.Contains("console session not readable"));
    }

    private sealed class ThrowingConsole : IConsoleSessionSource
    {
        // GetActive is the fail-closed read (null); only the strict read reports the failure.
        public ConsoleSession? GetActive() => null;
        public ConsoleSession? GetActiveOrThrow() => throw new InvalidOperationException("WTS not available");
    }

    [Fact]
    public async Task A_failing_power_call_is_logged_and_audited_after_done_was_sent()
    {
        _power.Throw = new System.ComponentModel.Win32Exception(5);
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_shutdown"}""")).Code);
        await _time.FireAsync(PowerController.StartDelay);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Contains(_audit.Entries, e => e.Kind == AuditEvent.PowerAction && e.Message.Contains("pc_shutdown failed"));
        Assert.Contains(_log.Lines, l => l.Contains("pc_shutdown") && l.Contains("failed"));
    }

    [Fact]
    public async Task A_service_stop_before_the_start_cancels_the_power_action()
    {
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_shutdown"}""")).Code);
        await _time.WaitArmedAsync(PowerController.StartDelay);
        _stop.Cancel();
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Empty(_power.Calls);
        Assert.Empty(_byes);
        Assert.Contains(_audit.Entries, e => e.Message.Contains("not started"));
    }

    [Fact]
    public async Task A_hanging_goodbye_does_not_hold_the_power_action_forever()
    {
        _controller.SayBye = _ => new TaskCompletionSource().Task; // never completes
        Assert.Equal("done", (await Send("r-1", """{"op":"run","action":"pc_sleep"}""")).Code);
        await _time.FireAsync(PowerController.StartDelay);
        await _time.FireAsync(PowerController.ByeBound);
        await _controller.Running.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal([PowerAction.Sleep], _power.Calls);
    }
}
