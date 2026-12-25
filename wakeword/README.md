# "Hey Shadow" wake word model

Used by the Windows tray (C#), the Android app and the settings page (TypeScript,
`ui/src/wake/`). Everything runs on the device that listens; no audio leaves it
before the phrase was heard.

**This repository has no "Hey Shadow" model.** It brings the two general feature models
and the code; the phrase model is yours to add
([docs/20](../docs/20-wake-word.md#the-model)): three files in
`<SHADOW_DATA_DIR>/wakeword/model/` of the Core, which hands them to the devices. Without
them "Hey Shadow" is not available and everything else works.

In `model/`, part of the apps:

| File | What it is |
|---|---|
| `melspectrogram.onnx` | openWakeWord v0.5.1 (Apache-2.0). `[1, samples]` float32, 16 kHz mono, **int16 value range**; output `[T, 32]`, then `y / 10 + 2`. 10 ms per frame. |
| `embedding_model.onnx` | Google speech_embedding (Apache-2.0). `[N, 76, 32, 1]` mel windows, every 8 frames (80 ms) → 96 values. |

On the Core, not here (`.gitignore` keeps them out):

| File | What it is |
|---|---|
| `hey_shadow.onnx` | At most 4 MB. One input `[N, frames, 96]` float32 (`frames` embeddings in a row; 16 = 2 s of sound) → one output `[N, dim]`, each value from −1 to 1 (end with `tanh`). `N` must be free. |
| `hey_shadow.json` | The last layer and the description, below. |
| `negatives.i8` | At most 2 MB. `negatives` × `dim` int8, row after row, value × 127: outputs of the network for sound that is not the phrase. Needed for the personal training; at least one row. |

```json
{"version": "1.0", "sha256": "<of hey_shadow.onnx, 64 lower-case hex digits>",
 "dim": 48, "frames": 16, "weights": [48 numbers], "bias": -1.5, "threshold": 0.6,
 "negatives": 4000}
```

`version`: 1 to 32 letters, digits, `.`, `_`, `+`, `-`. `dim`: at most 512. `frames`: at most
100. `threshold`: between 0 and 1, 0.5 if left out.

**Score** = sigmoid(output · weights + bias), once every 80 ms. Heard = score at or above the
threshold in 2 steps in a row; then 2 s of rest.

**Personal head.** The same last layer, trained again in the settings page with the
user's recordings (seconds, in the page). It is kept by the Core and
used only while its `version` and `sha256` match the model.

**Replacing the model.** Put the new files in place of the old ones and restart the Core. No
number is hard coded. Raise `version`; the settings page then offers to train again.

## Making your own model

1. Collect sound: many recordings of the phrase by many different speakers, and much more
   speech and noise without it, including phrases that sound alike. Use only
   recordings and voices whose terms allow what you want to do with the model.
2. Vary the examples: loudness, rooms, background noise, the place in the 2 s window; also
   the phrase with a command right behind it.
3. Turn everything into features with the two models in `model/`, exactly as above:
   sound → mel frames → embeddings → windows of `frames` embeddings, one every 80 ms.
4. Train a small network in a framework of your choice: windows → some layers → `dim`
   values with `tanh` → one linear layer → sigmoid. A few hundred kB are enough.
5. Export everything up to the `tanh` as `hey_shadow.onnx`; the linear layer becomes `weights`
   and `bias`. Write the network's outputs for a varied sample without the phrase to
   `negatives.i8`, and the sha256 of the file into the description.
6. Choose the threshold with hours of sound the training has not seen: count the false
   alarms per hour against the phrases that are missed.

## Tests

`test-model/` holds a stand-in with the same names and shapes for the tests: a network of
random numbers from a fixed seed whose "phrase" is a row of tones (`fixture.wav`). It knows no
speech and is in no package. `npm run wake:standin` in `ui/` writes it (`ui/src/wake/standIn.ts`);
`fixture.json` has the scores of the TypeScript pipeline, and the C# one must give the same.

Licences of the two feature models: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
