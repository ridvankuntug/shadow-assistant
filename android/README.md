# Android shell

Thin Kotlin app that hosts the **same `ui/` build used in the browser** in a
WebView and adds what the browser cannot do well on a phone: native
microphone capture, audio playback, Turkish TextToSpeech (fallback only),
vibration, notifications, encrypted token storage, and the default-assistant
role (opens from the assist gesture / power key).

- The UI talks to the host only through the **platform adapter**; the shell
  implements the `window.ShadowAndroid` bridge exactly as specified in
  [docs/03-platform-adapter.md §4](../docs/03-platform-adapter.md#4-android-bridge-contract-windowshadowandroid)
  (`bridgeVersion` 1).
- The app itself talks **only to the Core** (over `wss://`, e.g.
  `wss://<box>.<tailnet>.ts.net/ws` through the always-on box, or at home over
  `ws://` to the PC's private LAN address, see "Network"),
  never to Home Assistant or a model; the Firebase library also talks to Google once
  the Core offers push notifications (below). The WebSocket and `hello`/token flow are the UI's own,
  identical to the browser (`client: "android"`).
- Nothing listens in the background. The microphone is only open in the foreground:
  while you hold/latch the talk button, and for "Hey Shadow" (T42,
  [docs/20](../docs/20-wake-word.md); on by default, off in Ayarlar), which the page
  does itself. The WebView gets the microphone only for the bundled page and only if
  the app already has the permission (`WebAsk.kt`). Two background
  exceptions (below): the Buds case battery, a manifest broadcast receiver and
  a one-off WorkManager job, and push notifications, for which Google Play
  services start the app. No persistent notification, no periodic work.

| | |
|---|---|
| Language / build | Kotlin (AGP built-in Kotlin), Gradle wrapper, Kotlin DSL |
| AGP / Gradle / Kotlin | 9.5.0 / 9.8.2 / 2.2.10 (AGP's bundled Kotlin) |
| compileSdk / targetSdk / minSdk | 37 / 37 / 29 (Android 10) |
| Package | `app.shadowassistant.android`; debug builds `app.shadowassistant.android.debug` ("Shadow Debug") |

## Layout

| Path | What |
|---|---|
| `app/build.gradle.kts` | App module; task `copyUiBundle` copies `../ui/dist` into the APK assets (`assets/ui/`); tasks `generateNetworkSecurityConfigDebug` / `…Release` write the network security config per build type (see "Waking the PC") |
| `MainActivity.kt` | WebView host, hardening, lifecycle (`visibility` events), native error screen |
| `ShadowBridge.kt` | The `@JavascriptInterface` methods of `ShadowAndroid` |
| `CaptureController.kt` | Microphone state machine of the contract (permission, background cut, cancel) |
| `OnDeviceSpeech.kt` | On-device speech recognition while whisper is not available; which API levels ([docs/03 §4.7](../docs/03-platform-adapter.md#47-on-device-speech-recognition-t971)) |
| `AudioRecordRecorder.kt` | 16 kHz mono PCM capture → `audio/wav` |
| `AudioPlayer.kt` / `Speaker.kt` | `playAudio` (Core voice) / `speak` (TextToSpeech fallback) |
| `TokenCipher.kt`, `BridgeStorage.kt` | Keystore-encrypted device token, plain other keys |
| `CoreAddress.kt`, `CoreProbe.kt`, `CoreHealth.kt` | Core address parsing, cleartext gate (private IPv4 only), page CSP, home/away selection and reachability check (`/health`) |
| `LocalNetworkPermission.kt` | When the Android 17 local network permission is needed / asked at startup |
| `LegacyWakeSettings.kt` | T65.2: deletes the old wake settings (wake-svc addresses, wake token and its Keystore key) once at start |
| `CaseBattery.kt`, `CaseBatterySync.kt` | Buds case battery: validation, Core request, receiver + WorkManager job |
| `PushService.kt`, `PushSync.kt`, `PushStore.kt`, `PushMessage.kt` | Push notifications: `ShadowApp` (starts Firebase), FCM service and WorkManager job; registration; storage; opening a message, `ShownItems` (each item once) |
| `CoreHttp.kt` | The background jobs' requests to the Core |
| `AppStorage.kt` | Opens the stores (shared by the activity and the background jobs) |
| `Updater.kt`, `UpdateController.kt`, `UpdateFlow.kt`, `UpdateShortcutActivity.kt` | In-app update from GitHub Releases: checks (`UpdateRules`), download, `PackageInstaller`; the flow without a view (the page draws the screen, event `updateState`, T64.6) and the launcher shortcut's trampoline |
| `assist/AssistServices.kt` | `VoiceInteractionService` + session + recognition stub |
| `src/debug/` (`t8/`) | **Debug builds only:** the T8 measurement screen for the Android `SpeechRecognizer`, with its own launcher icon ([docs/17](../docs/17-voice-measurements.md#using-the-test-screen)); tests in `src/testDebug/` |
| `src/main/nsc/network_security_config.xml` | Template of the network security config: cleartext permitted in base-config (no ranges in NSC); the gate is in code |

## Build

Requirements: JDK 17+ (21 tested), Node 22+, Android SDK with
`platforms;android-37.0` and `build-tools;37.0.0`. The build is configured
with `android.builder.sdkDownload=false`, so it never installs SDK packages
(and never accepts licences) on its own; install them with Android Studio's
SDK Manager or `sdkmanager` yourself.

```sh
# 1. UI bundle (the APK embeds ui/dist unchanged; the build fails clearly if it is missing)
cd ui
npm ci
npm run build

# 2. APK — point Gradle at the SDK with ANDROID_HOME or android/local.properties (git-ignored):
#    sdk.dir=C\:/Users/<you>/AppData/Local/Android/Sdk
cd ../android
./gradlew assembleDebug          # Windows: gradlew.bat assembleDebug
./gradlew testDebugUnitTest lintDebug
```

Output: `app/build/outputs/apk/debug/app-debug.apk`.

Re-run `npm run build` in `ui/` whenever the UI changes; the next Gradle build
picks up the new `ui/dist`.

## Install

There is no Play Store release; the APK is installed by hand.

- USB: enable developer options + USB debugging, then
  `adb install -r app/build/outputs/apk/debug/app-debug.apk`.
- Or download the `shadow-release-apk` (or `shadow-debug-apk`) artifact of the
  **Android** workflow run on GitHub, copy it to the phone and open it (allow
  "Install unknown apps" for the file manager/browser once).

- Or, once a release build is installed, from inside the app: see
  [Releases and in-app update](#releases-and-in-app-update).

A debug APK is a separate app, **"Shadow Debug"**
(`app.shadowassistant.android.debug`): it installs next to the release app and
has its own token, settings and permissions. It has no in-app update (the
releases are for the release app only); install a newer debug APK by hand. For
daily use take the signed release APK from CI. Debug builds made before this
split used the release package name; for those see
[Debug build on the phone?](#debug-build-on-the-phone-one-time).

## Core setup (once)

1. Give the phone its own token on the Core machine (`.env`, see
   `.env.example`): a random value of at least 16 characters, e.g.
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

   ```
   DEVICE_TOKEN_ANDROID=<random value>
   ```

   The device name (`android`) is the lower-cased suffix; use another suffix
   for a second phone.
2. Let the Core accept connections from the always-on box: `CORE_HOST=0.0.0.0`
   (or the PC's LAN address `<pc-lan-ip>`), `CORE_PORT=8700` (default). Allow
   inbound TCP 8700 in the Windows firewall from the box (at least
   `<box-lan-ip>`). Restart the Core. Then give the Core its HTTPS address on
   the box: [docs/05 section 5](../docs/05-deploy.md#5-wake-endpoint-on-the-always-on-linux-box),
   "HTTPS addresses through Tailscale".
3. Open the app. There is no built-in address: the connect screen asks for
   it. Replace the example with `wss://<box>.<tailnet>.ts.net/ws`, paste the
   token and connect.
   The token is stored encrypted on the phone (below) and never logged.

## Network: home and away

The Core has an **away** and an optional **home** address (T21.3.3). Away:
the tailnet-only HTTPS address that Tailscale `serve` on the always-on box
proxies to the Core (`wss://<box>.<tailnet>.ts.net/ws`,
[docs/05 section 5](../docs/05-deploy.md#5-wake-endpoint-on-the-always-on-linux-box)).
Home: a plain LAN address, so the phone needs no Tailscale at home
(`ws://<core-lan-ip>:8700/ws`).
When the Core moves to the Pi (T23.2 step 5), only the `serve` target and the
Core's home address change (`ws://<pi-lan-ip>:8700/ws`); the app itself does
not ([docs/05 section 7](../docs/05-deploy.md#phone-addresses-through-the-pi-t221-t232-step-5),
"Phone addresses through the Pi").

- **Where they are entered.** Both on the UI's connect screen (Ayarlar ›
  Bağlantı ayarları, or **Adresi değiştir** on the Core screen): the away
  address as `shadow.coreUrl`, the home address in its own optional field
  (bridge `getHomeCoreUrl` / `checkHomeCoreUrl` / `setHomeCoreUrl`, T65.2;
  before, the native **Adresler** dialog). The home address may be empty.
- **Selection.** On every Core check (page loaded, return to the
  foreground, **Tekrar dene**, address/token change) the app
  asks the home address first with a 1.5 s timeout and uses it if the Core
  answers; otherwise it asks the away address. Over a plain address only the
  Core's proof that it knows the token counts (docs/22-core-proof.md). The page reads the
  address in use through the bridge key `shadow.coreUrl` (the home address
  while it is selected); a change reloads the page. If neither answers, the
  current choice is kept. The UI's reconnect logic is unchanged.
- **Cleartext gate.** Plain `ws://` is accepted only to a private
  IPv4 address written as a plain dotted quad (10.0.0.0/8, 172.16.0.0/12,
  192.168/16; `CoreAddress.isPrivateIpv4Literal`); hostnames, public
  addresses, IPv6, user info and forms like `10.1` or `010.0.0.1` are
  refused. Android's network security config cannot express address ranges,
  so it permits cleartext in base-config; the gate is in code (home address
  check, storage, probe) and in the page's CSP, which admits plain
  `ws://` only to the exact configured `host:port` (see "Security").
- **Upgrade.** A stored `wss://` Core address stays the away address. The
  old wake settings (wake-svc addresses, wake token) are deleted silently at
  the first start of a T65.2 build (`LegacyWakeSettings`).

There is no built-in Core address: on first launch the UI's connect screen
asks for it (its form shows the UI's generic `ws://localhost:8700/ws` example,
which the app refuses; replace it with the `wss://` address). A stored plain
`ws://` address the gate refuses (e.g. a hostname) is dropped at start
(`BridgeStorage.forgetUnusableCoreUrl`); the token is kept and the connect
screen asks again.

When the Core cannot be reached (or the address is not allowed, see below),
the app shows a native error screen with **Tekrar dene** and **Adresi
değiştir** (back to the UI's settings to edit the address). The check asks
the Core itself (same host and port): with TLS its `GET /health` (only a `200`
whose body says `"service":"core"` counts), over a plain address
`POST /device/prove` (docs/22-core-proof.md). It is run when the page has loaded, on
every return to the foreground and after the address or token changes. A
bare TCP connect would not do: the box's proxy accepts the connection even
while the PC is off (and answers `502`).

**Waking the PC (T65.2).** The Core wakes the PC: **Bilgisayarı uyandır**
(the "⋮" menu, and the PC band while the Core reports the PC off) sends
`pc_wake` over the page's WebSocket; the Core asks wake-svc on its own box
(T65.1) and the page shows the answer (with the wait for `locked` /
`rate_limited`). The phone needs no wake address or token any more, and
waking needs a reachable Core: the "Çekirdeğe ulaşılamıyor" screen has no
wake button. The entry appears only with a Core that lists `pc_wake`.

- **Development cleartext hosts come from the build, never from the
  repository, and are empty by default.** The network security config is
  generated from `app/src/main/nsc/` per build type
  (`generateNetworkSecurityConfigDebug` / `…Release`). **Debug builds only**:
  with the Gradle property `shadowCoreHost`
  (or the environment variable `SHADOW_CORE_HOST`) it allows plain `ws://` to
  that Core host. The value also becomes `BuildConfig.CORE_CLEARTEXT_HOST`
  (`CoreAddress.CLEARTEXT_HOST`), adds `ws://<host>:*` to the CSP and turns on
  mixed content. Only an IPv4 address or a DNS name is accepted. Local
  development build only: `./gradlew assembleDebug -PshadowCoreHost=<core-lan-ip>`
  (or the same key in `~/.gradle/gradle.properties`, outside the repository).
  A release build ignores it (its NSC and `BuildConfig` never get a cleartext
  host, even when the property is set). (`shadowWakeHost` went with T65.2.)

**Local network permission (Android 17+).** With `targetSdk` 37, Android 17
blocks connections to local network addresses unless the app holds the
runtime permission `ACCESS_LOCAL_NETWORK` ("Yerel ağ"). The Core's HTTPS name
resolves to a tailnet address (Tailscale's `100.64.0.0/10` range, through the
VPN), and a development build may use a LAN host; whether Android counts the
tailnet range as local is not verified on a device yet, so the permission is
kept. The app asks for it at
startup (together with the one-time notification prompt) and loads the UI
once it is granted. If it is denied, a separate native error ("Yerel ağ izni
gerekli", not "Çekirdeğe ulaşılamıyor") offers **Tekrar dene** (asks again)
and **Ayarları aç** (the app's settings page); granting it there and coming
back loads the UI without restarting the app. Older Android versions do not
have this permission and are unaffected.

**Tapped inbox notification (T88.4).** It opens the item it belongs to: the
whole answer for "Yanıt hazır, geçmişe bak", the inbox for anything else, also
when the app was closed. The intent carries only the item's id and goes through
a non-exported alias ([docs/03 §4.3](../docs/03-platform-adapter.md)).

**Buds case battery (T11).** Shadow does not read the Galaxy Buds case
itself; [Buds Case Widget](https://github.com/ridvankuntug/BudsCaseWidget)
(v0.2.0+) does and shares the last value (read-only provider + change
broadcast, permission `io.github.budscasewidget.permission.READ_CASE_BATTERY`,
protection level `dangerous`). If that app is installed, Shadow asks for the
permission once at startup, in the same dialog sequence as the others; if it
is not installed or the permission is denied, only this feature is off (allow
it later under the app's permissions in Settings). On the change broadcast,
whenever the app comes to the foreground and when the token is saved, a one-off unique
WorkManager job (needs a network; a newer trigger replaces it) reads the
provider and sends `POST /device/state` to the Core with the stored address
(`ws`→`http`, `wss`→`https`) and the device token as a bearer header. It gives
up quietly without the local network permission, token or address, retries
network errors/5xx at most 5 times and gives up on other answers (any 4xx). The
broadcast's extras are ignored (any app could send it): the value always
comes from the provider, whose owner is checked.

**Push notifications (T60).** New inbox items and answers that end after you left the
app arrive through Firebase Cloud Messaging, encrypted by the Core for this phone
([docs/02](../docs/02-core-protocol.md#push-notifications)). The build has only
`firebase-messaging`: no google-services plugin, no `google-services.json`, no
analytics. The app gets Firebase's client values from the Core (`GET /device/push`) when
it comes to the foreground and stores them; before that, or with a Core without push,
Firebase does not start. If the values change while the app runs, they count from its
next start. Setup: [docs/05 §7](../docs/05-deploy.md#push-notifications-t60).
When an item is resolved or deleted, the Core also sends a silent message and its notification
disappears, also with the app closed (T97.2); on a phone that lies still, when Android next wakes it.
A debug build has another package name, so a Firebase API key restricted to the released
app refuses it.

## Security notes

- **Device token**: `shadow.deviceToken` is encrypted with AES-256-GCM under a
  non-exportable Android Keystore key (`shadow.deviceToken.v1`, no user
  authentication so the assist gesture connects without a prompt); the blob
  is in its own SharedPreferences file and is bound to its key name (AAD). If
  the key is lost the blob is deleted and the UI asks for the token again. If
  encryption fails the token is **not** stored (never a plaintext fallback).
  Other keys (`shadow.coreUrl`, `shadow.quality`, …) are plain
  SharedPreferences. Backups and device-to-device transfer are disabled.
- **Cleartext** (T21.3.3): `network_security_config.xml` permits cleartext
  in base-config, because the home LAN addresses are entered on the phone and
  NSC cannot name address ranges; TLS always uses a system CA. The gate is in
  code: plain `ws://` (and the probe's `http://`) only to a private IPv4
  literal (see "Network"), refused everywhere else, and the app says so. A
  development build may add its `shadowCoreHost` (see "Waking the PC"). The
  updater accepts `https` only.
- **WebView**: the bundle is served by `WebViewAssetLoader` from
  `https://appassets.androidplatform.net/assets/ui/`; file and content access
  are off; DOM storage is off (storage goes through the bridge). Every request
  that is not a bundle asset is answered `403`, every navigation off the
  bundle is blocked, so no foreign page ever shares the WebView with the
  bridge; the bridge methods also do nothing unless the main frame is the
  bundle.
- **Content-Security-Policy** on every bundle response
  (`UiOrigin.pagePolicy`, fixed per page load): scripts only from the bundle
  (no inline, no eval; WebAssembly and the bundle's own worker for "Hey Shadow"), no frames/plugins, and `connect-src` limited to the
  bundle, `wss:` and plain `ws://<ip>:<port>` only for the exact configured
  Core address(es) that pass the cleartext gate (plus `ws://<host>:*` for a
  development build's Core host). WebSocket handshakes do not pass through
  `shouldInterceptRequest`, so this is what keeps a plain `ws://` connection
  — and the token in `hello` — from going anywhere else.
- **Mixed content** is off (`MIXED_CONTENT_NEVER_ALLOW`) unless a configured
  Core address is a plain `ws://` one that passes the gate (or a development
  Core host is set); only then `MIXED_CONTENT_ALWAYS_ALLOW`, because Chromium
  lets an https page open `ws://` only with it. All non-asset HTTP(S)
  requests are refused anyway, so it admits only WebSockets, which the CSP
  limits as above.
- WebView remote debugging (`chrome://inspect`) is on only in debug builds;
  there the page — and so the token — is inspectable over USB.

## Microphone format

`stopCapture` returns `{"mime":"audio/wav","data":<base64 NO_WRAP>,"durationMs":…}`:
16 kHz mono 16-bit PCM WAV. The Core accepts any `audio/*` mime in the `audio`
message and whisper-svc decodes WAV with PyAV/FFmpeg. 60 s (the UI's
auto-stop) is about 2.6 MB base64, far below the Core frame limit (36 MiB) and
whisper-svc's 25 MB upload limit. Audio past 65 s is dropped.

## Default assistant (power key)

1. Install and open the app once.
2. Settings → Apps → Default apps → **Digital assistant app** → *Default
   digital assistant app* → **Shadow** (wording differs by vendor).
3. Trigger it with the assist gesture:
   - Pixel/stock Android: Settings → System → Gestures → *Press and hold
     power button* → **Digital assistant**.
   - Samsung One UI: Settings → Advanced features → **Side button** → *Press
     and hold* → **Digital assistant** (shown on recent One UI versions; older
     ones only offer Bixby/power-off menu — then use the navigation gesture:
     swipe up from a bottom corner, or long-press the home button).

The assist gesture opens Shadow's main screen; press the talk button to speak.
(Starting to listen automatically on the assist gesture is not part of bridge
contract v1; it would need a new host event in docs/03.)

Known side effect: while Shadow is the default assistant, Android also makes
its recognition service the system default speech recognizer. Shadow's is a
stub that refuses requests (Shadow's own on-device recognition does not use it), so apps that use
the *system* `SpeechRecognizer` (not Gboard's own voice typing) get an error.

## CI and signing

Workflow: [`.github/workflows/android.yml`](../.github/workflows/android.yml)
(separate from `ci.yml`). On pushes to `main` and PRs touching `android/`, `ui/`, `VERSION` or the
workflow, and on manual dispatch, it builds `ui/dist`, runs unit tests and
lint, and builds the **debug APK** (artifact `shadow-debug-apk`). If all four
signing secrets exist (and the run is not a pull request) it also builds a
**signed release APK** (artifact `shadow-release-apk`) and verifies the
signature with `apksigner`. `versionCode` is the workflow run number, so each
CI release installs over the previous one. `versionName` is derived by Gradle
as `X.Y.<versionCode>`, where `X.Y` is the content of the root
[`VERSION`](../VERSION) file (its only source; the build stops if it is not
`X.Y`); local builds without
`-PshadowVersionCode` are `X.Y.0` / `1`.

The keystore never enters the repository: CI decodes it from a secret into
the runner's temp directory and deletes it at the end of the job.

### One-time setup (you)

1. Create an upload/signing key on your PC (keep the file and passwords in
   your password manager; losing them means users must uninstall to update):

   ```sh
   keytool -genkeypair -v -keystore shadow-release.jks -alias shadow \
     -keyalg RSA -keysize 4096 -validity 10000
   ```

   Keep `shadow-release.jks` **outside** the repository (`*.jks` is
   git-ignored anyway).
2. Base64-encode it (one line):
   - Git Bash / Linux: `base64 -w0 shadow-release.jks > keystore.b64`
   - PowerShell: `[Convert]::ToBase64String([IO.File]::ReadAllBytes("shadow-release.jks")) | Set-Content keystore.b64`
3. GitHub → repository → Settings → Secrets and variables → Actions → *New
   repository secret*, create:

   | Secret | Value |
   |---|---|
   | `SHADOW_KEYSTORE_BASE64` | contents of `keystore.b64` |
   | `SHADOW_KEYSTORE_PASSWORD` | keystore password |
   | `SHADOW_KEY_ALIAS` | `shadow` (the alias you chose) |
   | `SHADOW_KEY_PASSWORD` | key password |

   Delete `keystore.b64` afterwards.
4. Run the **Android** workflow (Actions → Android → Run workflow) and
   download `shadow-release-apk`.

Local signed build (optional): set the same values as environment variables
`SHADOW_KEYSTORE_PATH` (path to the `.jks`), `SHADOW_KEYSTORE_PASSWORD`,
`SHADOW_KEY_ALIAS`, `SHADOW_KEY_PASSWORD` and run `./gradlew assembleRelease`.
Without them `assembleRelease` produces an unsigned APK.

**No addresses in CI.** The CI workflow does not set `SHADOW_CORE_HOST`, and
must not: the release APK reaches the Core over `wss://`, or in plain text
only to a private IPv4 address the user enters on the phone (see "Network:
home and away").

The repository is public, so workflow artifacts can be downloaded by other
GitHub users. The APK contains no token and no address: the Core addresses
are entered on the phone.

Signing keys (`*.jks`, `*.keystore`) and `local.properties` are git-ignored and
must never be committed.

## Releases and in-app update

Design: [`docs/10-android-updates.md`](../docs/10-android-updates.md).

**Publishing (automatic, docs/10 D7):** every push to `main` whose app
sources (`android/`, `ui/`, `VERSION`; not `*.md`, test or debug-only sources) changed since the
latest release publishes a release. The **Android** workflow builds and tests
as usual, fails if any signing secret is missing, builds the signed APK
(`versionCode` = run number, `versionName` = `X.Y.<run>`), and a separate
`release` job (the only one with `contents: write`; it never sees the signing
secrets) publishes the GitHub Release `vX.Y.<run>` (tag created at the built
commit) with two assets:

- `shadow-vX.Y.<run>.apk`: the signed APK,
- `update.json`: `{"versionCode": N, "versionName": "X.Y.N", "apk": "shadow-vX.Y.N.apk", "sha256": "<hex>"}`,
  read back from the built APK by CI.

No release when nothing in the app changed (e.g. only the workflow or docs).
Pull requests, forks and manual runs never release. There is no manual tag
path: pushing a `v*` tag does nothing. A release is never overwritten: if the
release, its tag or a draft of it already exists (e.g. a re-run) the job fails.
To start a new `X.Y` line, edit the root `VERSION` file (e.g. `0.2` → `0.3`);
that commit itself releases.

**Versioning:** "newer" means a higher `versionCode` only (one run-number
counter for every build of this workflow). Never rename `android.yml`: a new
workflow restarts the run number at 1.

**Updating (phone):** long-press the Shadow icon → **Güncellemeleri denetle**.
It reads the latest release of this repository, shows "X.Y.Z mevcut" if its
`versionCode` is higher than the installed one, and on **Güncelle**:

1. asks once for "Bilinmeyen uygulamaları yükle" for Shadow (system settings),
2. downloads the APK (HTTPS only, hosts `api.github.com`, `github.com`,
   `objects.githubusercontent.com`, `release-assets.githubusercontent.com`,
   redirects re-checked, at most 60 MB) into the app's private cache,
3. checks SHA-256 against `update.json`, package name, `versionCode`
   (= `update.json`, > installed) and that the signer equals the installed
   app's (or is a key-rotation successor of it),
4. hands it to `PackageInstaller`; Android always shows its own install
   confirmation. The file is deleted afterwards.

Nothing is checked automatically or in the background. An in-place update keeps
the device token, settings, permissions and the assist role (same package, same
key, higher `versionCode`). Android itself also refuses a different key or a
lower version, without touching data.

### Debug build on the phone? (one-time)

Only for a debug build from before debug builds got their own package name
("Shadow Debug" is a separate app and needs none of this).

The update only works if the installed app is signed with the release key.
To find out without `adb`: open the newest CI `shadow-release-apk` (or a
release APK) on the phone. If it installs as an update, nothing to do. If the
installer refuses ("uygulama yüklenmedi" / package conflict), the phone has a
debug build; the installer changes nothing. Then choose once:

- **A. Reinstall (recommended):** uninstall, install the release APK, enter the
  device token again, re-grant permissions, pick Shadow as assist app again.
  All later updates keep data.
- **B. Key rotation** (APK Signature Scheme v3, Android 9+): rotate from the
  debug key to the release key with `apksigner rotate` and sign releases with
  the lineage. Keeps data but needs an extra CI signing step and a lineage
  file; the in-app check already accepts a rotation successor.
- **C. Debug key as release key:** not recommended (ties releases to a
  dev-tool key that can be regenerated).
