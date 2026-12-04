namespace Shadow.Pipe;

/// <summary>Constants of the tray &lt;-&gt; service pipe (docs/13 §3.1).</summary>
public static class PipeProtocol
{
    /// <summary>Pipe name without the <c>\.\pipe\</c> prefix (what NamedPipe*Stream take).</summary>
    public const string PipeName = "ShadowAssistant.Agent";

    /// <summary><c>pipeProtocol</c> of <c>pipe_hello</c> / <c>pipe_welcome</c>; a different value closes the pipe.</summary>
    public const int Version = 1;

    /// <summary>Largest message payload (the JSON, without the 4-byte length): 8 MiB.</summary>
    public const int MaxMessageBytes = 8 * 1024 * 1024;

    /// <summary>Largest raw (decoded) mirror chunk (docs/13 §7.4): 1 MiB.</summary>
    public const int MaxMirrorChunkBytes = 1024 * 1024;
}

/// <summary>Which end of the pipe sends a message (docs/13 §3.2 "Direction").</summary>
public enum PipeSender
{
    Tray,
    Service,
}
