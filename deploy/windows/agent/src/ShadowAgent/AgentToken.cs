namespace ShadowAgent;

/// <summary>
/// The agent token (docs/13 §1.2). Never logged, never in an exception message, never in
/// <see cref="ToString"/>: the clear value is reachable only through <see cref="Reveal"/>,
/// which the hello builder (AgentFrames) is the one caller of.
/// </summary>
/// <remarks>
/// A class, not a record: a record's generated ToString / PrintMembers would print the value.
/// The string itself cannot be wiped from memory (.NET strings are immutable); the process
/// memory is protected by the service account's isolation, not by this type.
/// </remarks>
public sealed class AgentToken
{
    /// <summary>The Core's MIN_AGENT_TOKEN_LENGTH.</summary>
    public const int MinLength = 32;
    /// <summary>The Core's MAX_AGENT_TOKEN_LENGTH.</summary>
    public const int MaxLength = 4096;

    private readonly string _value;

    private AgentToken(string value) => _value = value;

    /// <summary>Validates a decrypted token. The error never contains the value.</summary>
    public static bool TryCreate(string? value, out AgentToken? token, out string? problem)
    {
        token = null;
        var v = value?.Trim() ?? "";
        if (v.Length < MinLength) { problem = $"token is shorter than {MinLength} characters"; return false; }
        if (v.Length > MaxLength) { problem = $"token is longer than {MaxLength} characters"; return false; }
        if (v.Any(char.IsControl)) { problem = "token contains control characters"; return false; }
        token = new AgentToken(v);
        problem = null;
        return true;
    }

    /// <summary>The clear value; only for the <c>agent_hello</c> frame.</summary>
    internal string Reveal() => _value;

    public override string ToString() => "AgentToken(***)";

    public override bool Equals(object? obj) => ReferenceEquals(this, obj);

    public override int GetHashCode() => System.Runtime.CompilerServices.RuntimeHelpers.GetHashCode(this);
}
