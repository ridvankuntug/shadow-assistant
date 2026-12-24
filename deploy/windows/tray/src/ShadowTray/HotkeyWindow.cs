using System.Runtime.InteropServices;

namespace ShadowTray;

/// <summary>
/// Holds one global hotkey (T41): <c>RegisterHotKey</c> on a message-only window of the UI thread. Windows tells
/// only about this one key; there is no keyboard hook. Not covered by unit tests (it would take a real key).
/// </summary>
public sealed class HotkeyWindow : NativeWindow, IDisposable
{
    private const int WM_HOTKEY = 0x0312;
    private const uint MOD_NOREPEAT = 0x4000;
    private const int Id = 1;
    private static readonly IntPtr MessageOnly = -3;

    private readonly Action _pressed;

    private HotkeyWindow(Action pressed)
    {
        _pressed = pressed;
        CreateHandle(new CreateParams { Parent = MessageOnly });
    }

    /// <summary>Call and dispose on the UI thread. Null (logged) when Windows refuses the key, usually because another program has it.</summary>
    public static HotkeyWindow? Register(Hotkey key, Action pressed, Action<string> log)
    {
        ArgumentNullException.ThrowIfNull(key);
        ArgumentNullException.ThrowIfNull(pressed);
        ArgumentNullException.ThrowIfNull(log);
        var window = new HotkeyWindow(pressed);
        if (RegisterHotKey(window.Handle, Id, key.Modifiers | MOD_NOREPEAT, key.VirtualKey)) return window;
        log($"warning: hotkey {key.Text} not registered (error {Marshal.GetLastWin32Error()}; 1409 = another program has it)");
        window.DestroyHandle();
        return null;
    }

    protected override void WndProc(ref Message m)
    {
        // The action may dispose this window: nothing is touched after it.
        if (m.Msg == WM_HOTKEY) _pressed();
        else base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (Handle == IntPtr.Zero) return;
        UnregisterHotKey(Handle, Id);
        DestroyHandle();
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UnregisterHotKey(IntPtr window, int id);
}
