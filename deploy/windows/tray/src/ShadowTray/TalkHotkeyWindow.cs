using System.Runtime.InteropServices;

namespace ShadowTray;

/// <summary>
/// Holds the global talk hotkey (T41): <c>RegisterHotKey</c> on a message-only window of the UI thread. Windows tells
/// only about this one key; there is no keyboard hook. Not covered by unit tests (it would take a real key).
/// </summary>
public sealed class TalkHotkeyWindow : NativeWindow, IDisposable
{
    private const int WM_HOTKEY = 0x0312;
    private const uint MOD_NOREPEAT = 0x4000;
    private const int Id = 1;
    private static readonly IntPtr MessageOnly = -3;

    private readonly Action _pressed;

    private TalkHotkeyWindow(Action pressed)
    {
        _pressed = pressed;
        CreateHandle(new CreateParams { Parent = MessageOnly });
    }

    /// <summary>Call and dispose on the UI thread. Null (logged) when Windows refuses the key, usually because another program has it.</summary>
    public static TalkHotkeyWindow? Register(Hotkey key, Action pressed, Action<string> log)
    {
        ArgumentNullException.ThrowIfNull(key);
        ArgumentNullException.ThrowIfNull(pressed);
        ArgumentNullException.ThrowIfNull(log);
        var window = new TalkHotkeyWindow(pressed);
        if (RegisterHotKey(window.Handle, Id, key.Modifiers | MOD_NOREPEAT, key.VirtualKey))
        {
            log($"talk hotkey {key.Text} registered");
            return window;
        }
        log($"warning: talk hotkey {key.Text} not registered (error {Marshal.GetLastWin32Error()}; 1409 = another program has it)");
        window.DestroyHandle();
        return null;
    }

    protected override void WndProc(ref Message m)
    {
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

/// <summary>
/// The signal to the Shadow page (T41): one F24 press. The only place where the tray simulates a key; the caller
/// (<see cref="TalkPress"/>) has just checked that the page's window is in front. No keyboard has F24, so in another
/// window it would do nothing.
/// </summary>
public static class TalkSignal
{
    private const ushort VkF24 = 0x87, ScanF24 = 0x76;
    private const uint INPUT_KEYBOARD = 1, KEYEVENTF_KEYUP = 2;

    /// <returns>false when Windows did not take both events.</returns>
    public static bool Send()
    {
        INPUT[] press = [Key(0), Key(KEYEVENTF_KEYUP)];
        return SendInput((uint)press.Length, press, Marshal.SizeOf<INPUT>()) == press.Length;
    }

    private static INPUT Key(uint flags) =>
        new() { Type = INPUT_KEYBOARD, Data = new InputData { Keyboard = new KEYBDINPUT { Vk = VkF24, Scan = ScanF24, Flags = flags } } };

    [StructLayout(LayoutKind.Sequential)]
    private struct INPUT
    {
        public uint Type;
        public InputData Data;
    }

    /// <summary>The mouse part is unused, but it is the largest: SendInput refuses another size.</summary>
    [StructLayout(LayoutKind.Explicit)]
    private struct InputData
    {
        [FieldOffset(0)] public MOUSEINPUT Mouse;
        [FieldOffset(0)] public KEYBDINPUT Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MOUSEINPUT
    {
        public int X, Y;
        public uint MouseData, Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KEYBDINPUT
    {
        public ushort Vk, Scan;
        public uint Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint count, INPUT[] inputs, int size);
}
