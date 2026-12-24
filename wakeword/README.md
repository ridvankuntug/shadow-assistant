# "Hey Shadow" wake word model

Used by the Windows tray (C#), the Android app and the settings page (TypeScript,
`ui/src/wake/`). Everything runs on the device that listens; no audio leaves it
before the phrase was heard.

| File in `model/` | What it is |
|---|---|
| `melspectrogram.onnx` | openWakeWord v0.5.1 (Apache-2.0). `[1, samples]` float32, 16 kHz mono, **int16 value range**; output `[T, 32]`, then `y / 10 + 2`. 10 ms per frame. |
| `embedding_model.onnx` | Google speech_embedding (Apache-2.0). `[N, 76, 32, 1]` mel windows, every 8 frames (80 ms) → 96 values. |
| `hey_shadow.onnx` | `features` `[N, 16, 96]` (16 embeddings in a row, 2 s) → `embedding` `[N, 48]`, −1..1. |
| `hey_shadow.json` | The last layer ("head"): `weights`, `bias`; `version`, `sha256` of `hey_shadow.onnx`, `negatives` (rows), optional default `threshold` (else 0.5). |
| `negatives.i8` | `negatives` × `dim` int8, value / 127: embeddings of things that are not the phrase, for the personal training. |
| `fixture.wav`, `fixture.json` | Synthetic clip and the logits this pipeline must give (parity tests of both implementations). |

score = sigmoid(embedding · weights + bias), once every 80 ms. Heard = score at or
above the threshold in 2 steps in a row; then 2 s of rest.

**Personal head.** The same last layer, trained again in the settings page with the
user's recordings (seconds, in the page). It is kept by the Core, never here, and
used only while its `version` and `sha256` match the model.

**Replacing the model.** Same names and shapes; no value is hard coded, only the
fixture's logits change with it. Raise `version`, then the UI offers to train again.

Licences: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
