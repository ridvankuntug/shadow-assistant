# "Hey Shadow" (T42)

Say "Hey Shadow, ışığı kapat" in one breath instead of pressing the button. The device
that listens runs a small model itself; no audio leaves it before the phrase was heard.
Model files, their format and the scoring: [`wakeword/README.md`](../wakeword/README.md).

**The model is not in this repository and not in any package.** Whoever wants "Hey Shadow"
puts a model on the Core ([below](#the-model)); every device gets it from there. Without one
nobody listens and everything else works.

| Where | Who listens | When | Switch |
|---|---|---|---|
| Phone, tablet (the app) | the page in the WebView, `ui/src/wake/` | only while the app is on screen | Ayarlar → Hey Shadow, on by default |
| PC | the tray, not a browser page ([docs/13 §3.3](13-pi-core-and-agents.md)) | see there | tray menu, on by default |

A browser page never listens by itself, so one PC never wakes twice.

## The app

`WakeListener` (`listener.ts`) opens the microphone only while all of this holds: the
switch is on, the app is in front (background and a dark screen close it at once), the
Core is connected, has the feature `wakeword` and a model, speech to text works, nothing is being
recorded, nothing is spoken that must not be listened over ([below](#while-shadow-speaks)), no
confirmation is open, and neither the settings nor the connection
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
and the two general models are loaded with `import()` at the first use, from the same place
as the page; the phrase model comes from the Core (`modelParts.ts`). No CDN.

**The command** (`command.ts`): from the detection until 1.5 s of silence, at most 30 s. The
detection comes when the phrase has just been said, so the phrase is not in the recording and a
command in the same breath is there from its first word. What the phrase may leave behind (at
most 0.2 s) counts as no speech and is never sent alone. The silence that ends it is counted
only after something was said: the user may first look whether it listens. Nothing said within
8 s drops it without a sound. "Silence" is relative to the room: the quiet part of the last 5 s
is the noise floor, so a fan may hum. The tray uses the same times (`WakeListener.cs`).

## While Shadow speaks

"Hey Shadow" cuts in: the speech stops at once and the user is heard. Ayarlar → Hey Shadow →
"Konuşurken de dinle", on by default, kept on the Core for all devices
(`<SHADOW_DATA_DIR>/wakeword/settings.json`, `wakeword_set_while_speaking`). The page decides
(`listensWhileSpeaking` in `ui/src/assistant/state.ts`) and tells the tray in `wakeBusy`
(`speaking`), so the tray has no switch of its own. If one of Core, page and tray is older,
nobody listens while Shadow speaks, as before.

- **Its own voice** rarely wakes the model, so the rule is the usual one. Measured with files
  (default voice, 17 minutes of ordinary answers, each room three times): no false wake without
  a room, 1 to 4 per hour of speech in ordinary ones, 15 in a very echoing one. A stricter rule
  (0.9 in three steps instead of 0.7 in two) gives 0 to 1 and 6, but also hears less where
  hearing is already the weak side: against speech 15 dB below the user 68 % instead of 77 % of
  the calls, at 10 dB 43 % instead of 50 %. A false wake costs a pause of 8 s, a missed call is
  what the user notices.
- **On the PC the echo is taken out** (`EchoFreeMicrophone.cs`): Windows' own canceller, the Voice
  Capture DSP, removes what the default speaker plays from the microphone, Shadow's voice as well as
  a video. It runs only while the speaker plays something and for 10 s after that
  (`SwitchingMicrophone.cs`): in silence there is no echo, and the canceller gives no audio while no
  program has the speaker open. The plain microphone stays open meanwhile, so when the canceller stops,
  the tray goes on with what that one heard. It does not switch during a command unless the
  canceller stops. Measured with files (39 calls of one user, 3.6 minutes of
  speech in simulated rooms): with Shadow as loud as the user 31 calls are heard instead of 12,
  with Shadow 10 dB louder 28 instead of 11, in a very echoing room 30 instead of 14. In a quiet
  room it changes nothing worth mentioning (29 instead of 30). A real speaker at high volume
  distorts more than these files. Where it does not open or stops while the speaker plays, the tray
  takes the plain microphone and writes `no echo cancellation` to its log. It tries again when the
  default microphone or speaker changes, when listening is switched on again, and after 30 s, then at
  longer intervals up to an hour. The canceller's settings are the measured ones: no noise
  suppression, no automatic gain.
- **On the PC the other programs are turned down while the user is recorded** (`OtherSounds.cs`), to
  5 % of their own volume, after the wake word as well as after the key. What the canceller leaves
  of a video would else count as speech, and the recording ends only after 1.5 s without speech.
  The volumes from before are in `lowered-sounds.json` until they are back: Windows keeps a
  program's volume, so neither a crash of the tray nor the end of the program may leave it low. A
  volume the user changes meanwhile stays.
- **On the phone it needs a quiet speaker or headphones**, and so does a PC without the canceller.
  When Shadow's voice reaches the microphone as loud as the user's, few calls are heard.
- **An answer with "hey", "Shadow" or "Şado" in it** is not listened over: that does wake it. Nor
  is anything whose whole text the page does not know: a voice sample, or an answer that was cut
  by a lost connection, until its end has come.
- **What is left of its own voice is no command.** The speech stops only after the detection, and
  the room rings on. So nothing said in the first 0.5 s after such a detection counts as speech;
  it stays in the recording. Measured with speech that goes on 0 to 0.5 s after the detection:
  without this, more than half of the false wakes were sent as a command from 0.3 s on; with it
  none up to 0.3 s in any room, and in ordinary rooms almost none at 0.4 s. A longer time would
  cost more short commands: **one short word right behind the phrase ("Hey Shadow dur") is mostly
  taken for nothing said** while Shadow speaks. After a short pause it works.
- **No echo cancellation** in the page: the app plays the voice outside of the page, where the
  page's canceller has nothing to compare with, and it would change what the model hears.
- **Nothing is cancelled by the phrase.** A running turn goes on. If a command comes, it takes the
  place of the answer. If nothing is said within 8 s, or the Core finds no words, the answer goes
  on with the clip that was cut (a sentence or a few), from its beginning. That clip is
  not listened over the second time: if it was what woke the model, it would do so for ever. An
  urgent notification is one single clip: it is not said again, its text stays.
- Never while a confirmation is open, while the user records, or in game mode.

## In a call

On the PC (T105), while another program records from a microphone, nobody listens and the tray's
microphone is closed: a call would wake it falsely, and the spoken answer would go to the other
side. `MicrophoneUse.cs` looks once a second at Windows' audio sessions on all microphones: an active one
counts unless it belongs to the tray, to the WebView2 of its mini window or to a program the user
ignores. `CallPause` waits about 2 s before the pause and 3 s before the end.

- **A command that is being recorded** ends first. The key works as always.
- **Answers are shown, not spoken:** the tray tells the page `quiet` (`setQuiet` in
  `ui/src/assistant/controller.ts`). The page then asks the Core for `speech_prefs` mode `text`, so no
  speech is made, and plays nothing of an answer that begins meanwhile, also when the call ends before
  the answer does. What is being spoken when the call starts goes on. A confirmation is only
  shown as well. The window stays as long as such an answer takes to read, 8 s to a minute.
- **A virtual microphone** (NVIDIA Broadcast and the like) may record the real one only while a program uses
  the virtual one. As the default microphone it then pauses the tray, which stops it, which resumes the tray, without
  end. The tray does not guess: the user ignores that program ("yok say"); the log names it at each pause and its end.
- **Urgent notifications** are spoken as always: speech stays `enabled` for the Core.
- An older page ignores `quiet` and speaks; an older tray never says it.
- Menu, switch and ignored programs: [tray README](../deploy/windows/tray/README.md).

## False wakes

On the PC, a wrong wake can be reported with one click: the small red dot in the top right corner of
the mini window ("Yanlış uyandı", after "Kapat"). It is there only for what the latest
"Hey Shadow" led to: while it records, thinks, and shows or speaks the answer. Not for a press of the
key, not while a confirmation card waits, not in the app or the full UI.

- **The click** stops the recording, the turn and its speech, and the window closes. What was already
  done is not undone. If the wake cut into an answer, the window stays and that answer goes on, as
  after any false alarm; once the Core has found words in the recording it was already replaced and does not come back.
- **The sound** that woke it is stored on this PC: 3 s before the detection and at most 0.5 s after
  it, less if it had listened for less. Folder:
  `%LOCALAPPDATA%\ShadowAssistant\wakeword\false-wakes\`, one `false-wake-<UTC time>.wav` (16 kHz, mono,
  16 bit) and a `.json` of the same name with the `score` of the detection and the version of the
  `model`. The newest 300 stay; other files there are not touched. They are meant as "Hey Shadow
  değil" examples for a later training; nothing uses them yet.
- **Without a click nothing is written.** The sound of the latest wake is only in the tray's memory and
  dropped when the window hides, at the next wake or when the key starts a turn (a press during the
  recording only sends it). It never goes to the page, the Core or the log.
- **When nothing was said** the window closes by itself after the recording, and the dot with it: such
  a wake can be reported only until then.
- If it cannot be written, a balloon says so and the log has the reason.
- It needs a tray and a page that both know it: the tray says `report` with `wake`, the page answers
  `falseWake`. If one of them is older, there is no dot.

## The Core

- A recording made this way is an ordinary `audio` frame with `wake: true`. If "Hey Shadow" is at
  the front of the transcript all the same (said twice, or an older client that records from
  before the detection), the Core takes it off, however speech to text writes it (Hey Şado,
  Heyşadov, …; `withoutPhrase` in `core/src/wakeword.ts`). Nothing left: `wake_empty`, and the
  turn never happened.
- Everything said after a detection is a request, also after a wrong one. The Core once dropped
  transcripts without the phrase (`CORE_WAKE_CHECK`); the phrase is not in the recording any more,
  so that check is gone and the setting does nothing. **A Core that still has it drops every
  command of the new clients: update the Core first.**
- A detection may be wrong, so it changes nothing by itself: a running turn goes on, only its
  speech waits. The turn is replaced when the Core has found a command in the recording. Until
  the Core has answered, no other recording starts (65 seconds at most, then it is given up).
- A wake turn never answers a confirmation card, open before it or opened meanwhile: the Core
  ends it with `wake_empty`, and the clients do not start one.
- It keeps the recordings, the personal head and the switch in `<SHADOW_DATA_DIR>/wakeword/`
  (`core/src/wakeword.ts`): at most 300 recordings of 0.3 to 180 s, 40 MB together, each
  re-written as a plain 16 kHz mono WAV. Every authenticated device may list, add, play and
  delete them, as with the memory. Neither the log nor an error says more than counts.
- **Backup:** the folder is part of the encrypted daily backup like the rest of the data
  folder. (The Core keeps no audio of conversations at all, so there is none in it.)
- The head and the switch are sent to every client after `welcome` and when one changes.
- Not in role dev. Frames: [docs/02 "Hey Shadow"](02-core-protocol.md#hey-shadow).

## The model

Three files in `<SHADOW_DATA_DIR>/wakeword/model/` on the Core: `hey_shadow.onnx`,
`hey_shadow.json` and `negatives.i8`. How to put them there:
[docs/05 "Hey Shadow model"](05-deploy.md#hey-shadow-model). How to make them:
[`wakeword/README.md`](../wakeword/README.md#making-your-own-model).

- **The Core** (`core/src/wakeword-model.ts`) reads them once when it starts and checks sizes,
  the description and the sha256 of the network. One log line says which model it has, that
  there is none, or what is wrong; the last two mean "no model". A new model counts after a
  restart. The folder is in the backup like the rest of the data folder; "Tüm kayıtları sil"
  does not touch it.
- **Clients** learn the model with `wakeword_profile` and ask for the files with
  `wakeword_model_get`, over the authenticated socket and without naming a path. The page keeps
  them in IndexedDB, the tray gets them through its mini window's page (it has no token
  itself) and keeps them in its own folder. All of them check the sha256 and drop the
  old files when the Core names another model or none.
- **When the tray notices a change:** its page is not always open, so it loads it hidden once
  when the agent service's link to the Pi's Core comes back (as after a restart), at most
  every 5 minutes. Without the agent service only a start of the tray or an open mini
  window tells it (without a model also the look every 4 hours). Opening the mini window
  once always updates it at once. A recording that is running ends first.
- **A model that does not run** (a right sha256, but a network that does not fit its
  description) is found by scoring silence before the microphone is opened; the app says so in
  the settings and does not try it again until the model is another one or the page is loaded again.
- **Without a model**, and with a Core older than this: no microphone is opened, no permission
  is asked, Ayarlar → Hey Shadow says that none is installed and where one goes (stored
  recordings can still be played and deleted), and the tray's menu item says "model yok".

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
Negative: the model's bank (`negatives.i8`) and the "değil" recordings. The new layer may be above
the threshold on the negatives no more often than the model's own, so training never buys
recognition with more false wakes there. It then shows how many
examples are recognised and how often the "değil" recordings trigger, before and after. The
"after" is measured with each recording left out of the training that judges it (5 parts), so
it does not flatter; the first press on many recordings takes most of its time preparing them.
"Kişisel eğitimi kaldır" goes back to the model's own layer.

A head counts only for the model it was made for (`version`, `sha256`). After a new model the
devices use that model's own layer and the settings say so; the recordings are kept, so one
press trains again.
