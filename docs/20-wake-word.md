# "Hey Shadow" (T42)

Say "Hey Shadow, ışığı kapat" in one breath instead of pressing the button. The device
that listens runs a small model itself; no audio leaves it before the phrase was heard.
Model files, their format and the scoring: [`wakeword/README.md`](../wakeword/README.md).

| Where | Who listens | When | Switch |
|---|---|---|---|
| Phone, tablet (the app) | the page in the WebView, `ui/src/wake/` | only while the app is on screen | Ayarlar → Hey Shadow, on by default |
| PC | the tray, not a browser page ([docs/13 §3.3](13-pi-core-and-agents.md)) | see there | tray menu, on by default |

A browser page never listens by itself, so one PC never wakes twice.

## The app

`WakeListener` (`listener.ts`) opens the microphone only while all of this holds: the
switch is on, the app is in front (background and a dark screen close it at once), the
Core is connected and has the feature `wakeword`, speech to text works, nothing is being
recorded or spoken, no confirmation is open, and neither the settings nor the connection
or update screen is shown. A small "“Hey Shadow” dinleniyor" is on the stage meanwhile;
Android shows its own microphone dot too.

It never asks for the microphone permission. Without it, the listener stays quiet and
tries again after the first push-to-talk recording (which asks), on the next return to
the app, and when the switch is turned on. Any other failure (the microphone was taken away,
the models did not load) is shown on the stage and tried again every 15 seconds. The
microphone is opened only when the models are ready to listen.

Path: `captureWorklet.js` (AudioWorklet, 16 kHz, 80 ms steps, no echo cancellation, noise
suppression or gain control) → `worker.ts` (its own thread: onnxruntime-web, WebAssembly,
one thread) → `pipeline.ts` (features, score, detection, the command) →
`AssistantController.beginWake` / `sendWake`. The runtime (15 MB, about 4 MB compressed)
and the models (3 MB) are loaded with `import()` at the first use, from the same place as
the page. No CDN.

**The command** (`command.ts`): from 0.8 s before the detection until 1.5 s of silence, at
most 30 s; nothing said within 5 s drops it without a sound. "Silence" is relative to the
room: the quiet part of the last 5 s is the noise floor, so a fan may hum. Values are the
tray's too.

## The Core

- A recording made this way is an ordinary `audio` frame with `wake: true`. The Core takes
  "Hey Shadow" and what speech to text makes of it (Hey Şado, Heyşadov, …) off the front of
  the transcript, with a word or two of before that the pre-roll may hold. Nothing left:
  `wake_empty`, and the turn never happened.
- **Second check against false alarms:** if nothing like the phrase stands near the beginning of
  the transcript, the turn ends the same quiet way. Spelling is taken loosely (`wakeTranscript` in
  `core/src/wakeword.ts`). One log line with a count, never the words. `CORE_WAKE_CHECK=off`
  switches it off (then everything after a detection is a request).
- A detection may be wrong, so it changes nothing by itself: a running turn goes on, only its
  speech waits. The turn is replaced when the Core has found a command in the recording. Until
  the Core has answered, no other recording starts (65 seconds at most, then it is given up).
- A wake turn never answers a confirmation card, open before it or opened meanwhile: the Core
  ends it with `wake_empty`, and the clients do not start one.
- It keeps the recordings and the personal head in `<SHADOW_DATA_DIR>/wakeword/`
  (`core/src/wakeword.ts`): at most 300 recordings of 0.3 to 180 s, 40 MB together, each
  re-written as a plain 16 kHz mono WAV. Every authenticated device may list, add, play and
  delete them, as with the memory. Neither the log nor an error says more than counts.
- **Backup:** the folder is part of the encrypted daily backup like the rest of the data
  folder. (The Core keeps no audio of conversations at all, so there is none in it.)
- The head is sent to every client after `welcome` and when it changes.
- Not in role dev. Frames: [docs/02 "Hey Shadow"](02-core-protocol.md#hey-shadow).

## Settings and training

Ayarlar → Hey Shadow (`ui/src/ui/WakeSection.tsx`, logic in `studio.ts`): record or upload
examples (several files at once, any format the browser can decode), as "Hey Shadow" or
"Hey Shadow değil"; play, delete, clear; "Yeniden eğit"; "Dene" with a live score;
sensitivity (the threshold, shared by all devices). "Dene" ends after a minute; it and a
recording end at once when the page goes to the background. An upload over 20 s chosen as "Hey
Shadow" is taken as "Hey Shadow değil": it is a conversation, not an example.

"Yeniden eğit" (`train.ts`, in the page) trains only the last layer: logistic regression on
the model's 48 values, started at the model's own weights and pulled towards them. Positive:
the windows around the best place of each example, also louder, quieter and with noise.
Negative: the model's training bank and the "değil" recordings. The new layer may be above
the threshold on the negatives no more often than the model's own, so training never buys
recognition with more false wakes there. It then shows how many
examples are recognised and how often the "değil" recordings trigger, before and after. The
"after" is measured with each recording left out of the training that judges it (5 parts), so
it does not flatter; the first press on many recordings takes most of its time preparing them.
"Kişisel eğitimi kaldır" goes back to the model's own layer.

A head counts only for the model it was made for (`version`, `sha256`). After a new model the
devices use that model's own layer and the settings say so; the recordings are kept, so one
press trains again.
