using System.Text.Json;
using Microsoft.ML.OnnxRuntime;

namespace ShadowTray;

/// <summary>Scores a running 16 kHz mono stream, one step of <see cref="WakeModel.Step"/> samples at a time.</summary>
public interface IWakeScorer : IDisposable
{
    /// <summary>Adds the next step; true when the phrase scores at or above the threshold there.</summary>
    bool Hit(ReadOnlySpan<short> step);

    /// <summary>The score of the last step, 0 to 1.</summary>
    double Score { get; }

    /// <summary>The version of the phrase model.</summary>
    string Version { get; }

    /// <summary>Forgets what it heard, as after a long silence.</summary>
    void Reset();
}

/// <summary>
/// The last layer of the model: score = sigmoid(z · weights + bias). The base head comes with the model, a personal one
/// from the page (<c>wakeProfile</c>), trained there with the user's recordings.
/// </summary>
public sealed record WakeHead(string Version, string Sha256, float[] Weights, float Bias, double Threshold)
{
    public const double DefaultThreshold = 0.5;

    /// <summary>
    /// Null unless it is a complete head: <c>version</c>, <c>sha256</c>, <c>weights</c>, <c>bias</c> and a
    /// <c>threshold</c> between 0 and 1 (missing: <see cref="DefaultThreshold"/>).
    /// </summary>
    public static WakeHead? Parse(JsonElement o)
    {
        if (o.ValueKind != JsonValueKind.Object
            || !o.TryGetProperty("version", out var version) || version.ValueKind != JsonValueKind.String
            || !o.TryGetProperty("sha256", out var sha) || sha.ValueKind != JsonValueKind.String
            || !o.TryGetProperty("weights", out var w) || w.ValueKind != JsonValueKind.Array || w.GetArrayLength() is 0 or > 4096
            || !o.TryGetProperty("bias", out var b) || !Number(b, out var bias))
            return null;
        var weights = new float[w.GetArrayLength()];
        var i = 0;
        foreach (var e in w.EnumerateArray())
        {
            if (!Number(e, out weights[i++])) return null;
        }
        var threshold = DefaultThreshold;
        if (o.TryGetProperty("threshold", out var t) && (t.ValueKind != JsonValueKind.Number || !t.TryGetDouble(out threshold) || threshold is not (> 0 and < 1)))
            return null;
        return new WakeHead(version.GetString()!, sha.GetString()!, weights, bias, threshold);
    }

    /// <summary>A personal head belongs to the exact model it was trained on.</summary>
    public bool Fits(WakeHead model) =>
        Version == model.Version && Weights.Length == model.Weights.Length && string.Equals(Sha256, model.Sha256, StringComparison.OrdinalIgnoreCase);

    public double Logit(ReadOnlySpan<float> z)
    {
        double sum = Bias;
        for (var i = 0; i < Weights.Length; i++) sum += Weights[i] * z[i];
        return sum;
    }

    private static bool Number(JsonElement e, out float value)
    {
        value = 0;
        return e.ValueKind == JsonValueKind.Number && e.TryGetSingle(out value) && float.IsFinite(value);
    }
}

/// <summary>
/// "Hey Shadow" on the CPU (T42, wakeword/README.md): microphone samples → mel frames → speech embedding → the phrase
/// model → <see cref="WakeHead"/>. Streaming: each step runs every model once. One thread; not thread-safe.
/// </summary>
public sealed class WakeModel : IWakeScorer
{
    /// <summary>80 ms at 16 kHz.</summary>
    public const int Step = 1280;
    /// <summary>Samples before a step that its mel frames also need: with them a step gives exactly 8 frames.</summary>
    private const int Context = 480;
    private const int MelBands = 32, MelWindow = 76, EmbeddingSize = 96;

    private readonly RunOptions _run = new();
    private readonly Model _mel, _embed, _phrase;
    private readonly WakeHead _base;
    private readonly Func<WakeHead?> _personal;
    private readonly float[] _samples = new float[Context + Step];
    private readonly float[] _mels = new float[MelWindow * MelBands];
    private readonly float[] _embeddings;
    private readonly float[] _quietMels, _quietEmbeddings;

    /// <param name="features">Holds the two general models of <c>wakeword/model</c>, which come with the tray.</param>
    /// <param name="model">The phrase model from the Core (<see cref="WakeModelStore"/>).</param>
    /// <param name="personal">The personal head now, or null; used only when it fits this model.</param>
    public WakeModel(string features, WakeModelFiles model, Func<WakeHead?> personal)
    {
        ArgumentNullException.ThrowIfNull(features);
        ArgumentNullException.ThrowIfNull(model);
        _personal = personal ?? throw new ArgumentNullException(nameof(personal));
        _base = model.Info.Head;
        _embeddings = new float[model.Info.Frames * EmbeddingSize];
        OrtEnv.Instance().DisableTelemetryEvents();
        try
        {
            _mel = new Model(File.ReadAllBytes(Path.Combine(features, "melspectrogram.onnx")), _samples, [1, _samples.Length]);
            _embed = new Model(File.ReadAllBytes(Path.Combine(features, "embedding_model.onnx")), _mels, [1, MelWindow, MelBands, 1]);
            _phrase = new Model(model.Onnx, _embeddings, [1, _embeddings.Length / EmbeddingSize, EmbeddingSize]);
            // Start in silence, so the phrase is heard at once and not only when the buffers are full.
            var silence = new short[Step];
            for (var i = 0; i < MelWindow / 8 + 1 + _embeddings.Length / EmbeddingSize; i++) Logit(silence);
        }
        catch
        {
            Dispose();
            throw;
        }
        _quietMels = [.. _mels];
        _quietEmbeddings = [.. _embeddings];
    }

    public bool Hit(ReadOnlySpan<short> step)
    {
        Score = 1 / (1 + Math.Exp(-Logit(step)));
        return Score >= Head.Threshold;
    }

    public double Score { get; private set; }

    public string Version => _base.Version;

    public void Reset()
    {
        Array.Clear(_samples);
        _quietMels.CopyTo(_mels, 0);
        _quietEmbeddings.CopyTo(_embeddings, 0);
    }

    private WakeHead Head => _personal() is { } p && p.Fits(_base) ? p : _base;

    /// <summary>The score of the last 2 s, before the sigmoid.</summary>
    public double Logit(ReadOnlySpan<short> step)
    {
        if (step.Length != Step) throw new ArgumentException($"a step is {Step} samples", nameof(step));
        _samples.AsSpan(Step).CopyTo(_samples);
        for (var i = 0; i < Step; i++) _samples[Context + i] = step[i];
        using (var mel = _mel.Run(_run))
        {
            var frames = mel.Value;
            _mels.AsSpan(frames.Length).CopyTo(_mels);
            var into = _mels.AsSpan(_mels.Length - frames.Length);
            for (var i = 0; i < frames.Length; i++) into[i] = frames[i] / 10 + 2;
        }
        using (var embedding = _embed.Run(_run))
        {
            _embeddings.AsSpan(EmbeddingSize).CopyTo(_embeddings);
            embedding.Value.CopyTo(_embeddings.AsSpan(_embeddings.Length - EmbeddingSize));
        }
        using var z = _phrase.Run(_run);
        return Head.Logit(z.Value);
    }

    public void Dispose()
    {
        _mel?.Dispose();
        _embed?.Dispose();
        _phrase?.Dispose();
        _run.Dispose();
    }

    /// <summary>One network with one input, which reads its values from the array it was made with.</summary>
    private sealed class Model : IDisposable
    {
        private readonly InferenceSession _session;
        private readonly OrtValue _input;
        private readonly string[] _inputs, _outputs;

        public Model(byte[] network, float[] input, long[] shape)
        {
            using var options = new SessionOptions { IntraOpNumThreads = 1, InterOpNumThreads = 1, EnableCpuMemArena = false };
            _session = new InferenceSession(network, options);
            _inputs = [.. _session.InputNames];
            _outputs = [.. _session.OutputNames];
            _input = OrtValue.CreateTensorValueFromMemory(input, shape);
        }

        public Result Run(RunOptions run) => new(_session.Run(run, _inputs, [_input], _outputs));

        public void Dispose()
        {
            _input.Dispose();
            _session.Dispose();
        }
    }

    private readonly struct Result(IDisposableReadOnlyCollection<OrtValue> outputs) : IDisposable
    {
        public ReadOnlySpan<float> Value => outputs[0].GetTensorDataAsSpan<float>();

        public void Dispose() => outputs.Dispose();
    }
}
