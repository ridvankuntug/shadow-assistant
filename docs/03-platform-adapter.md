# Platform adapter

The UI (`ui/`) is one React app that runs in a normal browser and inside the
Android WebView shell (`android/`, milestone T6). Everything that depends on
the host — microphone, audio playback, text-to-speech, vibration,
notifications, persistent storage, foreground/background state and the device
class — sits behind a single interface, the **platform adapter**.

UI components and the assistant controller only use this interface. They never
call `getUserMedia`, `MediaRecorder`, `Audio`/Web Audio, `navigator.vibrate`,
`localStorage` or the Android bridge directly.

| File | Purpose |
|---|---|
| `ui/src/platform/types.ts` | The `PlatformAdapter` interface, error codes, storage keys |
| `ui/src/platform/web.ts` | Browser implementation |
| `ui/src/platform/android.ts` | Wrapper around the Kotlin bridge `window.ShadowAndroid` |
| `ui/src/platform/select.ts` | Picks the adapter at start-up |

## 1. The interface (TypeScript)

```ts
interface PlatformAdapter {
  readonly kind: "web" | "android";
  readonly clientKind: "web" | "android";   // sent as hello.client to the Core
  readonly mic: {
    start(): Promise<void>;                  // rejects PlatformError
    stop(): Promise<Utterance>;              // one complete encoded utterance
    cancel(): void;                          // stop and discard, never throws
    level(): number;                         // 0..1 input loudness, called every frame
  };
  readonly deviceSpeech?: {                  // Android (T97.1, §4.7): speech to text on the phone; absent = not possible here
    start(): Promise<void>;                  // rejects PlatformError; level() is mic.level()
    stop(): Promise<string>;                 // the recognized text, never empty
    cancel(): void;                          // stop and discard, also an awaited result
    onEnded(listener: () => void): () => void; // the recognizer ended by itself (`speechEnded`): call stop()
  };
  readonly playback: {
    play(clip: { mime: string; data: string }): Promise<void>; // resolves when finished OR stopped
    stop(): void;
    level(): number;                         // 0..1 output loudness
    unlock(): void;                          // called from a user gesture (autoplay rules)
  };
  readonly tts: {
    mode: "core";                            // single voice: the Core (tts-svc) speaks, the app plays it via playback
    fallback?: {                             // Android only: native TextToSpeech when the Core has no audio
      speak(text: string): Promise<void>;    // resolves when finished OR stopped
      stop(): void;
    };
  };
  readonly storage: { get(key): string | null; set(key, value): void; remove(key): void };
  vibrate(pattern: number[]): void;          // ms on/off pattern; ignored where unsupported
  notify(title: string, body: string, item?: { id: string; urgent: boolean }): void; // optional; ignored where unsupported
  claimItem?(id: string, raise: number): boolean; // Android (T60): false = the phone had this raise of the item already (push)
  shownItems?(): string[];           // Android (T97.2): the item ids whose system notification is there now
  dismissItem?(id: string): void;    // Android (T97.2): the item is gone; its system notification goes too
  deviceClass(): "phone" | "tablet" | "desktop";
  prefersReducedMotion(): boolean;
  isVisible(): boolean;
  onVisibilityChange(listener: (visible: boolean) => void): () => void; // returns unsubscribe
  readonly gemini?: {                         // Android only (T15): hand over to Gemini; absent = no button
    available(): boolean;                    // asked at start and on each return to the foreground (T16.3)
    open(): void;                            // fixed target picked by the host
    onFailed(listener: () => void): () => void; // nothing could be started (T16.3): the UI shows a hint
  };
  readonly health?: {                         // Android only (T101, docs/21 D7): Health Connect; absent = older shell or browser
    status(): HealthStatus | null;           // healthStatus(); type ids and states, never a value; null = no usable answer
    request(): void;                         // healthRequest(): Android's permission screens, only from "İzin ver"
    openSettings(): void;                    // healthOpenSettings()
    sync(): void;                            // healthSync()
    onChange(listener: () => void): () => void; // the `healthChanged` event: ask status() again
  };
  proveCore?(url: string): Promise<"proven" | "unauthorized" | "unreachable">; // Android (T104): asked before each plain ws:// socket; never rejects
  readonly app?: {                           // Android only (T16.2): the installed app, for "Güncelleme ve sürüm"
    versionName?: string;                    // e.g. "0.1.57"
    versionCode?: number;                    // e.g. 57
    openUpdates?: () => void;                // opens the update screen (T64.6: drawn by the page, `update`); absent = not offered
    homeAddress?: {                          // T65.2: the Core's home address, a connect screen field; absent = no field
      current(): string;                     // getHomeCoreUrl(); "" = none
      check(url: string): "invalid" | "cleartext" | null; // checkHomeCoreUrl(url); null = would be stored
      set(url: string): "invalid" | "cleartext" | null;   // setHomeCoreUrl(url); "" removes it
    };
    coreCheck?: {                            // T64.6: the shell's Core check, drawn by the page; absent = no Core screen
      current(): ShellCoreStatus;            // the last `coreStatus` event; { state: "ok" } before the first
      onChange(listener: (s: ShellCoreStatus) => void): () => void; // every event, also a repeat
      retry(): void;                         // retryConnection()
      openAppSettings(): void;               // openAppSettings()
    };
    update?: {                               // T64.6: the shell's update flow, drawn by the page; absent = no update screen
      current(): ShellUpdateState;           // the last `updateState` event; { state: "idle" } before the first
      onChange(listener: (s: ShellUpdateState) => void): () => void;
      check(): void;                         // updateCheck()
      install(): void;                       // updateInstall()
      openInstallSettings(): void;           // updateOpenInstallSettings()
      cancel(): void;                        // updateCancel()
    };
    back?: {                                 // T64.7: Android's Back (§4.6); absent = the host's own Back
      report(hasLayers: boolean): void;      // setBackLayers()
      onBack(listener: () => void): () => void; // the `back` event
    };
    openedNotification?: {                   // T88.4: the tapped inbox notification; absent = a tap only opens the app
      current(): string | null;              // getOpenedNotification(); the item id, null = none
      onOpen(listener: () => void): () => void; // the `notificationOpened` event
      clear(id: string): void;               // clearOpenedNotification(id)
    };
    pageStart?: PageStart;                   // T88.2: getPageStart(); sent with the page's first `hello`
  };
}

type Utterance = { mime: string; data: string; durationMs: number };
```

- `Utterance.mime` is the base MIME type without parameters (`audio/webm`,
  `audio/ogg`, `audio/mp4`, `audio/wav` …). `data` is standard base64 without a
  `data:` prefix. The UI sends it unchanged as the Core `audio` message
  (`{"type":"audio","id":"…","mime":"…","data":"…"}`); whisper-svc decodes it
  with ffmpeg/PyAV.
- `durationMs` is used to drop accidental taps (< 300 ms). `0` means "unknown"
  and disables that check.
- `PlatformError.code` is one of `permission_denied`, `not_supported`, `busy`,
  `not_recording`, `capture_aborted`, `playback_failed`, `timeout`,
  `cancelled`, `unknown`, and for `deviceSpeech` also `language_unavailable`,
  `no_speech` and `recognizer_failed`. The UI shows a Turkish message for each, except
  `cancelled` (the host abandoned a pending request, see §4.2): that one only
  ends the capture, silently.
- `capture_aborted`: the host cut a running recording because the app went to
  the background (Android `onPause`; the web adapter never does this, see
  §4.5), and this is the `stop()` that follows; no audio is returned or sent (§4.5). The UI ends the
  capture with a short note ("recording stopped, nothing sent"), not as a
  microphone failure. `not_recording` stays for a `stop()` with no recording
  at all.

### Storage keys

| Key | Value |
|---|---|
| `shadow.coreUrl` | Core WebSocket URL, e.g. `ws://localhost:8700/ws` |
| `shadow.deviceToken` | Device token for `hello` (secret — see below) |
| `shadow.quality` | `high` / `medium` / `low` (absent = device default) |
| `shadow.voiceReplies` | `1` / `0` (absent = on) |
| `shadow.ttsVoice` | tts-svc voice id sent with Core `speak` and `speech_prefs` (absent = the Core's default). Used on web and Android alike (the Core is the single voice); the native fallback ignores it. |
| `shadow.ttsSpeed` | "Konuşma hızı", 0.7-1.5, sent as `speed` with `speak` and `speech_prefs` when the Core has `speech_tuning` (absent = normal). The native fallback ignores it. |
| `shadow.ttsSteps` | "Kalite" of Supertonic voices, 5-12, sent as `steps` in the same way (absent = 8). |

### How the app uses it

- **Push-to-talk.** Press: if Shadow is speaking or a turn is in flight, the
  controller first *barges in* — `playback.stop()` (and `tts.fallback.stop()`), then a
  Core `cancel` for that turn — and calls `mic.start()`. Release: `mic.stop()`,
  then one `audio` message. While a confirmation is pending nothing is
  cancelled; the utterance is the voice answer. Recording auto-stops after 60 s.
  (Not an adapter concern, but useful to know: after cancelling a running Core
  turn the controller holds the next `user_text`/`audio` until the Core's
  `state: idle`, at most 2 s, because the Core answers `busy` until the
  cancelled turn has wound down.)
- **Push-to-talk without whisper (T97.1).** While whisper-svc is `down`
  (not detail `error`), `loading` or `disabled` (PC off, nobody signed in, game mode) and the
  host has `deviceSpeech`, the talk button uses that instead of `mic`; otherwise nothing
  changes (without `deviceSpeech` the button is off, as before). The choice is made at the press and holds for that
  capture. The text is sent as a `user_text` with `onDevice: true`, a mark that only a "yanlış
  anladın" note uses (T98.1), so every permission and confirm rule applies as for typed text. **It never answers a confirm card**: the Core takes a spoken yes
  only from `audio` it transcribed itself and refuses `user_text` with `busy` while a card is
  open. The app therefore does not listen while a card is open (notice: use the buttons), and drops
  the words if one was open at any moment from the press to the result, also when it is gone again
  (same notice). Any failure is shown and ends there: no other recognizer, no recording.
- **Replies, streamed (Core with `speech_stream`).** After `welcome` lists the
  feature, the app sends `speech_prefs` ([02 §Streamed speech](02-core-protocol.md#streamed-speech)):
  `enabled` = the voice-replies switch, always mode `audio` (with the voice
  from Settings → Ses; mode `text` only in the PC tray's mini window during a call, docs/20). It sends it again when the
  switch or the voice changes. The Core then sends the answer
  sentence by sentence as `speech_chunk` frames while the text streams, and the
  app does **not** send `speak` after `assistant_done` (that would speak twice).
  The **queue rule**: one queue per turn; each chunk is played with
  `playback.play(clip)`, and each call starts only after the previous promise
  resolved, so the adapter never gets two overlapping calls. "Speaking" is shown from the first chunk until the
  queue is empty after the turn's `final` chunk (or 35 s after `assistant_done`
  without one, or when the socket drops). Barge-in, Durdur and switching voice
  replies off call `playback.stop()` / `tts.fallback.stop()` and clear the
  queue; later chunks of that turn are dropped. A failing clip shows a notice
  and skips the rest of that answer.
  **Native fallback (Android):** when the Core reports `error tts_unavailable`
  for the turn (it then stops synthesizing and sends `final`) and **no clip of
  that turn has arrived yet**, the whole answer text (from `assistant_done`, clipped to 2000 chars like `speak`;
  waited for if needed) is spoken once with `tts.fallback.speak(text)` through
  the same queue, and the notice is dropped. If a clip already arrived, the
  clips that came are played and the rest stays silent (the notice stays) —
  speaking the full text would repeat the start. Without `fallback` (web) the
  answer is only shown as text, as before.
- **Replies, after the answer (older Core, no `speech_stream`).** On
  `assistant_done`, if voice replies are on, the app sends `speak` and plays
  the returned `speech` clip with `playback.play`. "Speaking" is shown while
  that promise is pending. The `speak` frame carries the voice chosen in
  Settings → Ses (`voice`, omitted for the default). If the Core answers the
  `speak` with an `error` (e.g. `tts_unavailable`) while the app still waits
  for it, a host with `tts.fallback` speaks the reply text with
  `tts.fallback.speak(text)` instead (once; the notice is dropped; a failing
  fallback shows `tts_failed`). The voice preview ("Dene") always uses `speak`
  and has no fallback (it previews a Core voice).
- **Usage limit.** `error usage_limit` is shown as "Kullanım limitine ulaşıldı;
  HH:MM'de sıfırlanır." (the time from `retryAt`, with the date when it is not
  today; without `retryAt` only the first part).
- **Lifecycle.** While `isVisible()` is false the 3D render loop stops. Coming
  back to the foreground triggers an immediate reconnect attempt if the socket
  dropped.
- **3D quality default.** `deviceClass()`: `phone` → low, `tablet` → medium,
  `desktop` → high, unless the user picked one (`shadow.quality`).

## 2. Adapter selection

At start-up `selectAdapter(window)`:

1. no `window.ShadowAndroid` → web adapter;
2. `window.ShadowAndroid` has every required method (see §4) **and**
   `getInfo()` returns `bridgeVersion: 1` → Android adapter;
3. otherwise (incomplete or incompatible bridge) → web adapter, with a console
   warning.

The bridge must therefore be injected **before the page loads**
(`addJavascriptInterface` before `loadUrl`).

## 3. Web adapter

- Microphone: `getUserMedia({audio: {echoCancellation, noiseSuppression,
  autoGainControl}})` + `MediaRecorder` (first supported of
  `audio/webm;codecs=opus`, `audio/webm`, `audio/ogg;codecs=opus`, `audio/mp4`).
  The stream is opened per utterance and released afterwards, so the browser's
  recording indicator is only on while talking. An `AnalyserNode` provides
  `level()`. A recording keeps running when the tab is hidden and its audio is
  sent normally (§4.5).
- `getUserMedia` exists only in secure contexts: **https or `localhost`**. A
  phone opening the UI over plain `http://<lan-address>` cannot record; so
  `mic.available` is `false` and the UI shows no talk button, only the text
  field (`start()` would reject with `not_supported`). The same holds for an
  https page framed by an `http://` one. (The Android shell uses native capture
  and is not affected.)
- Playback: one shared `AudioContext`; clips are decoded with
  `decodeAudioData` and played through an analyser (for `level()`).
  `stop()` resolves the pending `play()`.
- TTS: `mode: "core"`, no `fallback` (a reply the Core cannot synthesize is shown as text only).
- Storage: `localStorage`, falling back to memory when it is blocked. The
  device token is therefore readable by scripts on the same origin; serve the
  UI from a trusted origin only.
- Vibration: `navigator.vibrate` when present. Notifications: not used.
- Device class: coarse pointer and short screen side < 600 px → phone,
  < 1024 px → tablet; fine pointer → desktop.

## 4. Android bridge contract (`window.ShadowAndroid`)

The Kotlin shell exposes one object named `ShadowAndroid` through
`WebView.addJavascriptInterface(bridge, "ShadowAndroid")`. Every method is a
public `@JavascriptInterface` method. **Only strings, numbers, booleans and
`void` cross the bridge**; structured data is JSON in a string.

JavaScript calls these methods on a WebView-owned background thread
(the "JavaBridge" thread). Do audio work on your own threads/handlers and
never block the bridge thread for long.

### 4.1 Methods

| Method (Kotlin) | Returns | Kind | Notes |
|---|---|---|---|
| `getInfo(): String` | JSON | sync | `{"bridgeVersion":1,"appVersion":"0.1.57","appVersionCode":57,"deviceClass":"phone","reducedMotion":false}`. `bridgeVersion` is required and must be `1`; `appVersion` (versionName), `appVersionCode` (versionCode, T16.2), `deviceClass` (`phone`/`tablet`/`desktop`) and `reducedMotion` are optional (defaults: unknown, unknown, `phone`, the WebView's `prefers-reduced-motion`). |
| `startCapture(requestId: String)` | void | async | Start recording one utterance. Callback `{"ok":true}` once the mic is actually recording, or an error (`permission_denied`, `busy`, `not_supported`; `capture_aborted` if the activity went to the background before recording began, see §4.5). |
| `canListenOnDevice(): Boolean` | bool | sync | Whether the phone can recognize speech without the audio leaving it (T97.1, §4.7). Asked once when the page starts. `false` or missing = the talk button needs whisper. Optional, only together with `startListening`. |
| `startListening(requestId: String)` | void | async | As `startCapture`, with Android's on-device recognizer (tr-TR) instead of the recorder: same permission, `busy`, pause and cancel rules, and never both at once. Callback `{"ok":true}` once it listens, or an error (also `language_unavailable`, `no_speech`, `recognizer_failed`). Then `stopCapture` answers `{"ok":true,"text":"…"}` or an error, and `cancelCapture` also ends a result that is still awaited (its `stopCapture` answers `cancelled`). Optional. |
| `stopCapture(requestId: String)` | void | async | Stop and encode. Callback `{"ok":true,"mime":"audio/mp4","data":"<base64>","durationMs":1840}`. `data` = whole file (e.g. AAC in MP4 from `MediaRecorder`, or WAV), base64 `NO_WRAP`. Error `capture_aborted` if the shell cut the recording on `onPause` since the last `startCapture` (§4.5); `not_recording` if nothing was recording. |
| `cancelCapture()` | void | sync | Stop and discard; no callback. Must be safe when idle. |
| `getInputLevel(): Float` | 0..1 | sync | Current input loudness (e.g. RMS of the last buffer). Called up to 60×/s — keep it a field read. Optional; missing = 0. |
| `playAudio(requestId: String, mime: String, base64: String)` | void | async | Play a clip (currently `audio/wav` from tts-svc). Callback `{"ok":true}` when playback **finishes or is stopped by `stopAudio()`**; `playback_failed` if it cannot be decoded/played. A new `playAudio` while playing stops the old clip first (and answers its callback `{"ok":true}`). |
| `stopAudio()` | void | sync | Stop playback. Must be safe when idle. |
| `getOutputLevel(): Float` | 0..1 | sync | Output loudness while playing or speaking. Optional; missing = 0. |
| `speak(requestId: String, text: String)` | void | async | Native `TextToSpeech` (Turkish voice) — **fallback only**: replies are normally Core audio played with `playAudio`; the UI calls `speak` only when the Core cannot produce audio (`tts_unavailable` / a failed `speak`). Callback `{"ok":true}` when the utterance finishes **or is stopped by `stopSpeaking()`**; error otherwise. |
| `stopSpeaking()` | void | sync | Stop TTS. Must be safe when idle. |
| `vibrate(patternJson: String)` | void | sync | e.g. `"[30,60,30]"` — on/off milliseconds starting with "on". Optional. |
| `notify(title: String, body: String)` | void | sync | System notification, used for a confirmation request while the app is in the background. On the lock screen as `notifyItem`. Optional. |
| `notifyItem(id: String, title: String, body: String, urgent: Boolean)` | void | sync | System notification for one inbox item (docs/08 T7.w.5d): own channel (silent, or the urgent channel), one notification per item id; dismissing it does not delete the item. `id` is the item's id, or `turn:<turn id>` for an answer. On the lock screen "Yeni bildirim" stands in for the text if the phone's setting hides sensitive content. Optional; the UI falls back to `notify`. |
| `claimItem(id: String, raise: Int): Boolean` | bool | sync | The page has raise `raise` (`raised`, 1 for an answer) of the item `id` (as in `notifyItem`), in front or not (T60). `false` = the phone took it already, e.g. as a push (docs/02 *Push notifications*): no `notifyItem` for it. A push of a claimed item is not shown. Optional; missing = as `true`. |
| `shownItems(): String` | JSON array | sync | The ids (as in `notifyItem`) whose system notification is there now (T97.2). The page asks right before it asks the Core for the inbox after a connect; an `n-…` id that is then not listed is gone. Optional (with `dismissItem`). |
| `dismissItem(id: String)` | void | sync | The item is gone from the inbox: its system notification is removed, silently; nothing happens without one (T97.2). Also used for the page's own `summary` (T98.3). Optional. |
| `canOpenGemini(): Boolean` | bool | sync | Whether the shell can open Gemini on this device (T15): the Gemini app (`com.google.android.apps.bard`) or else `https://gemini.google.com/app` in a browser. Asked when the UI starts and again each time the app returns to the foreground (T16.3); `false` or missing = no Gemini button. Optional (with `openGemini`). |
| `openGemini()` | void | sync | Opens that fixed target (never `ACTION_ASSIST`, which would reopen Shadow as the default assistant). Takes no argument, so the page cannot start an arbitrary intent. Before calling it the UI cancels a recording and stops speech; leaving the app then pauses it (§4.5). When no target starts, the shell sends the event `geminiFailed` (§4.3). Optional. |
| `openUpdates()` | void | sync | Opens the update screen (T16.2; the same one as the launcher shortcut "Güncellemeleri denetle"), from the UI's "Güncelleme ve sürüm" page. T64.6: the page draws it from the `updateState` event; the shell starts a new check unless a step runs (then it only sends that step again). Takes no argument. Before calling it the UI cancels a recording and stops speech. Optional; missing = the page shows no button. |
| `getHomeCoreUrl()` | String | sync | The Core's home address (T65.2; before, the native **Adresler** dialog): the address the shell asks first, falling back to `shadow.coreUrl` (T21.3.3). `""` when none is stored. Optional, only together with `checkHomeCoreUrl` / `setHomeCoreUrl`; missing = no field. |
| `checkHomeCoreUrl(url: String)` | String | sync | Checks a home address without storing it: `""` = it would be stored (`""` as the address too: none), `invalid` (not a `ws(s)://host[:port][/path]` URL without user info, query or fragment) or `cleartext` (plain `ws://` to anything but a private IPv4 literal or a development build's host). The connect screen asks before it saves the Core address and token. |
| `setHomeCoreUrl(url: String)` | String | sync | Stores the home address after the same check (`""` removes it) and answers like `checkHomeCoreUrl`; nothing is stored on a problem. A changed address makes the shell check the Core again (home first), which may reload the page with the new CSP. The page calls it after writing `shadow.coreUrl`, so the shell can still tell a home address written back from a new away address. |
| `retryConnection()` | void | sync | "Tekrar dene" on the page's Core screen (T64.6, event `coreStatus`). The shell decides what it means: while the local network permission is missing it asks for it again, else it checks the Core again; the answer is the next `coreStatus` event. No argument, nothing returned. Optional, only together with `openAppSettings`; missing = the page shows no Core screen. |
| `openAppSettings()` | void | sync | "Ayarları aç" on the page's local network screen (T64.6): this app's own system settings page (a fixed target). No argument, nothing returned. Optional (see `retryConnection`). |
| `updateCheck()` | void | sync | The update screen's "Tekrar dene" after a failed check (T64.6, event `updateState`): a new check, as `openUpdates()`. No argument, nothing returned; the answer is the next `updateState`. Optional, only together with `updateInstall`, `updateOpenInstallSettings` and `updateCancel`; missing = the page shows no update screen. |
| `updateInstall()` | void | sync | "Güncelle", or "Tekrar dene" after a failed download/install (T64.6). The page passes nothing: the shell downloads the release **it** found, verifies size, SHA-256, package, versionCode and signer, and hands it to `PackageInstaller` (Android always asks to confirm). Ignored unless the screen offers that button. Optional (see `updateCheck`). |
| `updateOpenInstallSettings()` | void | sync | "Ayarları aç" while the "install unknown apps" access is missing (T64.6): Android's page for this app (a fixed target). On the return with access granted the shell continues the download itself; if the page cannot be opened, the state becomes `needInstallAccessManual`. Optional (see `updateCheck`). |
| `updateCancel()` | void | sync | "Vazgeç" / "Kapat" (T64.6), and Back on the update screen (T64.7): closes the update screen (state `idle`). While a step runs (checking, downloading, installing: no button then, only Back) it only hides the screen: the step goes on in the shell (also across a recreation of its activity, which takes the step over instead of checking again), its progress is not sent, and the screen comes back (a new `updateState`) once the step ends — its result, an error or Android's install confirmation — or with `openUpdates()`. Optional (see `updateCheck`). |
| `setBackLayers(hasLayers: Boolean)` | void | sync | Whether the page has an open layer (T64.7, §4.6): sent on each change and once when the page starts. Only a boolean. While it is `true` Android's Back comes to the page as the event `back`; otherwise the shell keeps Android's own Back. Optional; missing = Android's Back as before. |
| `getOpenedNotification()` | String | sync | The inbox item id (as given to `notifyItem`) of the last tapped notification the page has not cleared yet; `""` when none (T88.4). The shell keeps it across a page load and a recreation of its activity. Optional, only together with `clearOpenedNotification`; missing = a tap only opens the app, as before. |
| `clearOpenedNotification(id: String)` | void | sync | The page has shown that item (T88.4). Another one tapped meanwhile stays. Optional (see `getOpenedNotification`). |
| `getPageStart()` | String | sync | Why this page was loaded (T88.2): `cold`, `recreated` (the activity was built again), `renderer_gone`, `address_home` / `address_away` (the Core address in use changed to that one), `policy` (same address, another page policy), `permission` (local network permission granted) or `retry` (native panel). Never an address. The page sends it with its first `hello` (docs/02 `pageStart`). Optional. |
| `healthStatus(): String` | JSON | sync | Health Connect on this phone (T101, docs/21 D7): `{"supported":true,"known":["steps"],"granted":["steps"],"background":true,"history":true,"syncing":false,"lastOk":1798525300000,"error":null}`. `known` / `granted`: type ids this phone has / may read; `error`: `null`, `network`, `forbidden`, `no_core`, `hc`. `{"supported":false}` below Android 14. Never a health value. Optional, only together with the next three; missing = "Bu bölüm için uygulamayı güncelle." |
| `healthRequest()` | void | sync | "İzin ver": Android's permission screens for what is missing, up to four one after the other; ignored while one is open. The only place that asks (§4.4). `healthChanged` follows. Optional (see `healthStatus`). |
| `healthOpenSettings()` | void | sync | Health Connect's own page for this app (a fixed target; else the app's settings page). The permission for exercise routes can only be given there. Optional (see `healthStatus`). |
| `healthSync()` | void | sync | "Şimdi eşitle": a run now, unless one is running. `healthChanged` says when it begins and ends. Optional (see `healthStatus`). |
| `proveCore(requestId: String, url: String)` | void | async | Asks the Core at `url` to prove that it knows the device token (T104, [docs/22](22-core-proof.md)). The page calls it before every WebSocket to an address without TLS. Only a stored address (home or away) is asked, with the stored token. Callback `{"ok":true,"state":"proven"}`, `"unauthorized"` (a Core that does not know the token) or `"unreachable"` (anything else, also an address that is not stored). Only `proven` opens the socket. No answer within 15 s counts as `unreachable`. Optional. |
| `getItem(key: String): String?` | string or null | sync | Persistent storage (see storage keys). Store `shadow.deviceToken` encrypted (e.g. Android Keystore-backed). |
| `setItem(key: String, value: String)` | void | sync | |
| `removeItem(key: String)` | void | sync | |

Required for the bridge to be accepted: `getInfo`, `startCapture`,
`stopCapture`, `cancelCapture`, `playAudio`, `stopAudio`, `speak`,
`stopSpeaking`, `getItem`, `setItem`, `removeItem`. The rest are optional.

### 4.2 Async results: `window.__shadowAndroidCallback`

Async methods return immediately. When the operation completes, Kotlin calls
the JavaScript function the adapter installs:

```js
window.__shadowAndroidCallback(requestId, payload)
```

- `requestId` — the string passed into the method (opaque; echo it back).
- `payload` — a JSON **string** (or an object literal). Success:
  `{"ok":true, ...fields}`. Failure:
  `{"ok":false,"error":{"code":"permission_denied","message":"…"}}` with a code
  from the list in §1 (unknown codes become `unknown`).
- Call it exactly once per request, on the UI thread:

```kotlin
fun reply(requestId: String, json: JSONObject) {
    // JSONObject.quote() produces a valid JS string literal of the JSON text.
    val js = "window.__shadowAndroidCallback(${JSONObject.quote(requestId)}, ${JSONObject.quote(json.toString())})"
    webView.post { webView.evaluateJavascript(js, null) }
}
```

A request id fits one page load only: an answer that comes after a reload is ignored.

`startCapture` and `stopCapture` time out after 15 s on the JS side (the
adapter reports `timeout`; a later callback for that id is ignored). After such
a timeout the adapter calls `cancelCapture()`: the shell must then drop that
pending request and must not start recording for it — even if the user grants
the microphone permission afterwards.
If `cancelCapture()` is called while a `startCapture` request is still pending
(e.g. the permission dialog is open), the shell answers that cancelled request
exactly once with `{"ok":false,"error":{"code":"cancelled"}}` and does not
start recording for it. The UI ignores `cancelled` silently (no error shown).
The UI does not call `startCapture` again until the previous one has been
answered, because `cancelCapture()` is not tied to a request and a late
cleanup would otherwise stop the newer recording.
`playAudio` and `speak` have no timeout — answer them when playback/speech
ends or is stopped.

### 4.3 Events: `window.__shadowAndroidEvent`

The shell pushes host events with:

```js
window.__shadowAndroidEvent(name, payload)   // payload: JSON string or object
```

| Event | Payload | When |
|---|---|---|
| `visibility` | `{"visible":false}` / `{"visible":true}` | `onPause` / `onResume` of the activity hosting the WebView |
| `geminiFailed` | `{}` | after `openGemini()` when no Gemini target could be started (T16.3); the UI shows a short hint and asks `canOpenGemini()` again |
| `coreStatus` | `{"state":"ok"}`, `{"state":"unreachable","address":"host:port"}`, `{"state":"cleartext","address":"host"}`, `{"state":"localNetwork"}` | after each Core check of the shell (T64.6: page load, return to the foreground, a changed address or token, `retryConnection()`), and once the local network permission request was answered without it. The page draws its Core screen for anything but `ok` (the texts of the former native panel); a repeat brings a screen closed with "Adresi değiştir" back. The decision (probe, home/away choice, cleartext gate, permission) stays in the shell; no token is ever in it. No wake button (T65.2): waking goes through the Core, which this screen cannot reach. After "Tekrar dene" the page shows "Bağlanıyor…" with the button disabled (T83.1) until the next event of any kind, at least 600 ms, at most 20 s, then says that it was tried; a shell must therefore answer every `retryConnection()` with an event, also a repeat. The first `ok` after "Tekrar dene" also makes the page connect at once instead of waiting for its reconnect timer (up to 30 s). |

| `updateState` | `{"state":"idle"}` (no screen), `checking`, `{"state":"upToDate","installed":"0.1.57"}`, `{"state":"available","version":"0.1.58","installed":"0.1.57"}`, `needInstallAccess`, `needInstallAccessManual`, `{"state":"downloading","percent":42}`, `installing`, `waiting`, `done`, `aborted`, `busy`, `{"state":"failed","error":"<kind>","retry":"check"\|"install","status":-1}` | each change of the shell's update flow (T64.6), and again after a new page load while the screen is open (also a request that came before the page loaded: the launcher shortcut on a cold start, an install result after process death). `error`: `network`, `noRelease`, `badRelease`, `blocked`, `tooLarge`, `hash`, `package`, `notNewer`, `signer`, `generic`, `conflict`, `storage`, `install` (with the installer's `status`); `retry` only where "Tekrar dene" applies. The page draws the texts of the former native UpdateActivity. Only what the screen shows: never a URL, digest, file path or token. |

| `notificationOpened` | `{}` | an inbox notification was tapped while the page runs (T88.4), and after a page load while one is not cleared yet. The page reads it with `getOpenedNotification()`. |
| `speechEnded` | `{"id":"<requestId>"}` | the recognizer of the running capture (by its `startListening` id) ended by itself, with a result or an error (T97.1). The page calls `stopCapture`, which answers at once. Another id is ignored. |
| `healthChanged` | `{}` | the health permission screens or Health Connect's settings were closed, or a health sync began or ended (T101). The page asks `healthStatus()` again. |
| `back` | `{}` | Android's Back key/gesture while the page last reported `setBackLayers(true)` (T64.7, §4.6). The page closes its top layer. Carries nothing. |

**Notification entry (T88.4).** The `PendingIntent` of an inbox item's notification targets the
non-exported `<activity-alias>` `.NotificationActivity` of MainActivity with
`action.OPEN_NOTIFICATION` and the item id in the data URI (`shadow-item:<id>`, so every item has its
own `PendingIntent`). No text is in it, and no other app can send it: MainActivity reads an item id
only through that alias. Warm: `onNewIntent`; cold: `onCreate`, unless the activity is restored or
comes from Recents. The page waits for the inbox list, then opens the answer of an item with `turnId`
(docs/02 *Conversation restore*), the inbox for any other item, and the history for an answer that
cannot be found. A confirmation's notification still only opens the app.

**Update entry (T64.6).** The launcher shortcut starts `UpdateShortcutActivity`: no view, its own
task affinity (the launcher's CLEAR_TASK must not clear the conversation), it starts
MainActivity through the non-exported `<activity-alias>` `.UpdateActivity` with
`action.SHOW_UPDATES` (`NEW_TASK | SINGLE_TOP`, never CLEAR_TASK: singleTask MainActivity comes
to the front with `onNewIntent`, the WebView stays) and finishes. The install-status
`PendingIntent` targets the same alias. MainActivity is exported (launcher, assist), so it
honours the two update actions only when the intent's component is that alias: no other app
can send it a fake install result or a "show" request. After process death the result arrives
in `onCreate`; `InstallSessions` then has no session and calls it UNKNOWN, so it is still shown.

The adapter combines this with `document.visibilityState`; either one hidden
means "in background". Calling `webView.onPause()/onResume()` as well is
recommended so the WebView throttles timers.

### 4.4 Permissions and errors

- `RECORD_AUDIO` is requested by the shell at the first `startCapture` (runtime
  permission). While the system dialog is open, keep the request pending and
  answer the callback after the user decides: `{"ok":true}` or
  `permission_denied`. If the user chose "don't ask again", answer
  `permission_denied` immediately (the UI explains how to enable it).
- "Hey Shadow" (T42, docs/20) does not go through the bridge: the page uses
  `getUserMedia`. The shell grants it only to the bundled page, in front, with
  `RECORD_AUDIO` already granted, and never asks from there. It also opens the file
  chooser for `<input type="file">` (sound files).
- Health Connect (T101): asked only by `healthRequest()`, in four screens: data, symptoms, medical, then
  history and background (Android gives these only next to a data type). A refusal goes on with the next
  one. The exported alias `HealthPermissionUsage`, which only the system can start, is the page Android
  requires for these permissions; it just opens the app.
- Audio focus: request transient focus while recording/playing/speaking;
  losing focus while playing should stop playback and answer the pending
  `playAudio`/`speak` callback with `{"ok":true}`.
- Microphone held by another app → `busy`. Device without a microphone →
  `not_supported`.
- A thrown exception in a sync method is caught by the adapter and treated as
  "unsupported/ignored"; do not rely on that — return quietly instead.

### 4.5 Lifecycle

1. Activity `onCreate`: configure the WebView (JavaScript on, media playback
   without user gesture allowed), `addJavascriptInterface(bridge, "ShadowAndroid")`,
   then load the UI bundle (`ui/dist`, built with a relative base).
2. The page starts, `selectAdapter` finds the bridge, calls `getInfo()` once and
   installs `__shadowAndroidCallback` / `__shadowAndroidEvent`.
3. `onPause`: send `visibility {visible:false}`; stop playback/TTS, answering
   their pending callbacks. **`onPause` does not cancel a pending
   `startCapture` (the permission dialog pauses the activity too); it only cuts
   a recording that is already running**, discarding its audio. The UI only
   stops rendering 3D on `visibility {visible:false}`; cutting the recording
   is the shell's job. After such a cut, the next `stopCapture` answers
   `{"ok":false,"error":{"code":"capture_aborted"}}` (once; a `stopCapture`
   after that answers `not_recording`) and the UI ends the capture with a
   short note, sending nothing. A `stopCapture` that was already called before
   `onPause` is not affected: the recording had ended, so its audio (recorded
   in the foreground) is answered normally. A `startCapture` still pending at
   `onPause` is answered as in §4.4 once the user decides; it is cancelled
   only by `cancelCapture()` (§4.2). It must never begin recording while the
   activity is in the background: after a permission grant, start once the
   activity is resumed; if the mic would start while the activity is paused
   for any other reason (e.g. slow mic start, user pressed Home), release it
   and answer `capture_aborted`.

   Web (browser tab, for comparison): the web adapter does **not** cut a
   recording when `document.visibilityState` becomes `hidden`. A running
   `MediaRecorder` keeps recording and its audio is sent on the next
   `mic.stop()` as usual — whether the user was holding the button or had
   latched recording on with a tap; the latched 60 s auto-stop also sends its
   audio while the tab is hidden. A `getUserMedia` that completes while the
   tab is hidden records normally. Visibility only pauses 3D rendering and
   triggers the reconnect on return; it never touches the microphone, and the
   web adapter never reports `capture_aborted`.
4. `onResume`: send `visibility {visible:true}`; the UI reconnects to the Core
   at once if the socket dropped.
5. `onDestroy`: release `MediaRecorder`, `MediaPlayer`/`AudioTrack` and
   `TextToSpeech`.

The WebSocket connection to the Core is made by the UI itself (same
`hello`/token flow as the browser, `client: "android"`); the shell does not
proxy it. The Core URL and token are entered in the UI and stored through
`setItem`.

### 4.6 Back (T64.7)

Android's Back closes what is on top first; the app goes to the background only from the main
screen (the conversation, nothing open).

- **The page's stack** (`ui/src/ui/backStack.ts`, `useBackLayer(open, onBack, level)`): every
  layer registers while it is open — the "⋮" menu, the side panels (Hafıza and the connection
  settings go back to Ayarlar, Geliştirme to where it opened from, the rest to the conversation),
  the connection message box, the Core screen (back to the page, as "Adresi değiştir"), the update
  screen (`updateCancel()`). Back closes the top one: the highest level first (update screen over
  Core screen over the page's own layers), then the latest opened. A layer leaves the stack when
  it closes. The connection screen shown for a missing or refused configuration is the main
  screen, not a layer.
- **Report, not a question:** the page calls `setBackLayers(true/false)` whenever the stack
  becomes non-empty / empty, so the shell knows before Back is pressed and decides at once. No
  request id, no timeout, no answer. On Back the shell sends `back` only while the page reported a
  layer; a `back` that finds the stack already empty (its last layer closed a moment before and the
  report is on its way) does nothing.
- **The shell's order** (`BackRoute`): the page's top layer (`back`, only for the trusted bundle
  once it has loaded); else Android's own Back — also with the fallback panel (bundle missing, load
  failed), where there is no page. A new page load forgets the old page's report until the new
  page reports. (The native wake panels that closed first and the address dialog went with T65.2.)
- **API levels:** with predictive Back (targetSdk 36+ on API 36+, where `onBackPressed` is never
  called) an `OnBackInvokedCallback` is registered only while Back is the shell's, so on the main
  screen Android's predictive animation stays. Where the platform still calls `onBackPressed`
  (API 29–32, and 33–35 without the manifest opt-in) the same decision runs there. No
  androidx.activity.
- **Web:** the browser's Back is unchanged; Escape closes the top layer (also with a keyboard on
  Android).

### 4.7 On-device speech recognition (T97.1)

The rule: **the audio does not leave the phone.** The only Android API that promises this is
`SpeechRecognizer.createOnDeviceSpeechRecognizer` (with `isOnDeviceRecognitionAvailable`).
`createSpeechRecognizer` may send the audio to a server, and `EXTRA_PREFER_OFFLINE` is only a
preference, so it is never used; a test keeps it out of the release code.

| Android API | What happens |
|---|---|
| 29-30 | not available: the on-device API does not exist |
| 31-37 | the on-device API. 37 is the installed SDK, where it is not deprecated |
| 38 and up | **not available until checked.** Google's reference marks both methods as deprecated for a coming level, in favour of `EXTRA_PREFER_OFFLINE`. What they do on that level has to be read before `OnDevicePolicy.LAST_CHECKED_API` is raised |

- The system picks its own on-device service. The app names none, so it can reach neither another
  app's recognizer nor its own refusing `ShadowRecognitionService`.
- A missing Turkish pack is the error `language_unavailable`. The app does not start a download.
- The recognizer decides when the utterance is over (a pause), also while the button is still
  held; the text is then sent at once. In tap-to-talk one press within 1.5 s after that is taken as the
  user's "send" and does nothing (also a long one: they look the same at that moment), so it does not
  interrupt the turn. It gets 8 s to start and 8 s to answer after the stop.
- Leaving the app cuts it (`capture_aborted`), also while it is still starting. After `stopCapture`
  it no longer listens and may finish its answer.
- "Hey Shadow" (T42) does not use it: it needs whisper and does not listen while whisper is off.
- Code: `OnDeviceSpeech.kt`, `CaptureController.kt`; page: `talksOnDevice` in `assistant/controller.ts`.

## 5. Changing the contract

The Android bridge is versioned by `getInfo().bridgeVersion` (currently `1`).
Additive changes (new optional methods, new optional fields) keep the version.
Anything else bumps it; the UI falls back to the web adapter when it does not
recognise the version. Keep `ui/src/platform/android.ts` and this document in
sync.
