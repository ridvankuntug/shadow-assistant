# Third-Party Notices

Shadow Assistant is licensed under the MIT License (see [LICENSE](LICENSE)).
It includes or is planned to include material from the third-party projects
listed below. Each is used under the terms of its own license, reproduced here.

Dependencies installed through npm or pip are covered by their own package
metadata and are not listed individually.

---

## Jarvis

- Source: https://github.com/adewaskar/jarvis
- License: MIT
- Version used: commit `1c4016a` (2026-08-05)
- Usage: Parts of the user interface (milestone T3) are adapted from this
  project. Each adapted file starts with a header comment that names its
  origin and refers to this notice:
  - `ui/src/scene/Core.tsx` — reactor ring shader (from `src/scene/Core.tsx`)
  - `ui/src/scene/Particles.tsx` — particle shell (from `src/scene/Particles.tsx`)
  - `ui/src/scene/Scene.tsx`, `ui/src/scene/drive.ts` — canvas, per-frame rig
    and the shared drive object (from `src/scene/Scene.tsx`)
  - `ui/src/scene/Effects.tsx` — postprocessing chain (from `src/scene/Scene.tsx`)
  - `ui/src/scene/phaseStyle.ts` — phase colours and spin rates (from
    `src/store.ts` and `src/scene/Scene.tsx`)
  - `ui/src/platform/web.ts` — microphone/output level metering (from
    `src/lib/audio.ts`)
  - `ui/src/index.css` — palette, accent variable, scanline overlay, status
    dot (from `src/index.css`)

  Not taken: the wake word (Picovoice), Web Speech API speech recognition and
  synthesis, voice activity detection, the Claude bridge, hand tracking,
  camera, music, panels and orbit images.

```
MIT License

Copyright (c) 2026 Aditya Dewaskar

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## Piper voice models (tts-svc)

The text-to-speech service downloads Piper voice models at runtime into its
voice directory (`TTS_VOICE_DIR`, the `/voices` volume in Docker). The models
are **not** part of this repository or of the tts-svc image; each download is
pinned to a repository commit and verified against a pinned SHA-256
(`services/tts-svc/tts_svc/voices.py`). Each model keeps its own license, as
stated in its `MODEL_CARD`. Generated audio is played locally and not
redistributed.

Checked 2026-10-28: the official Piper voice repository
(`rhasspy/piper-voices`) contains one Turkish voice, `tr_TR-dfki-medium`.
The two other Turkish voices in Piper's voice list (`fahrettin`, `fettah`) are
only published in a third-party mirror (k2-fsa / sherpa-onnx packaging) and are
taken from there.

| Voice | Quality | Source | License |
|---|---|---|---|
| `tr_TR-dfki-medium` (default) | medium | https://huggingface.co/rhasspy/piper-voices/tree/5041a7a49ae5b3a0f30e6837769eb03fdbb231bd/tr/tr_TR/dfki/medium | **CC BY-NC-SA 4.0** — https://creativecommons.org/licenses/by-nc-sa/4.0/ (dataset: MaryTTS `dfki-ot-data`, https://github.com/marytts/dfki-ot-data/) |
| `tr_TR-fahrettin-medium` | medium | https://huggingface.co/csukuangfj/vits-piper-tr_TR-fahrettin-medium/tree/ec73b891c2f4f9b14b1f14dab62b90ea0eb983ad | CC0 per its MODEL_CARD (dataset: https://github.com/NabuCasa/voice-datasets) |
| `tr_TR-fettah-medium` | medium | https://huggingface.co/csukuangfj/vits-piper-tr_TR-fettah-medium/tree/2ebce1b57d884634c3b349670a3971f0ec9440f1 | CC0 per its MODEL_CARD (dataset: https://github.com/NabuCasa/voice-datasets) |

All three are fine-tuned from Piper's U.S. English `lessac` (medium) voice, as
stated in their model cards.

**Non-commercial voice.** `tr_TR-dfki-medium` is licensed CC BY-NC-SA 4.0: it
may be used for this personal, non-commercial assistant, but not commercially.
It stays the default because it is the only Turkish voice with verifiable
upstream provenance. For any commercial use, switch `TTS_VOICE` to one of the
CC0 voices (whose license statement comes from the third-party mirror's model
card) and do not offer `dfki`. Attribution for `dfki`: "dfki (Turkish) Piper
voice, rhasspy/piper-voices, trained on MaryTTS dfki-ot-data, CC BY-NC-SA 4.0".

## Supertonic 3 model (tts-svc)

The five `tr_TR-f1-supertonic` … `tr_TR-f5-supertonic` voices use one model that
the service downloads at runtime in the same way (pinned revision, size and
SHA-256). It is **not** part of this repository or of the tts-svc image.

| Model | Source | License |
|---|---|---|
| Supertonic 3 (Supertone Inc.) | https://huggingface.co/Supertone/supertonic-3/tree/724fb5abbf5502583fb520898d45929e62f02c0b (upstream archived; the same weights are in `supertone-oss-archive/supertonic-3`) | **OpenRAIL-M**, with use restrictions — https://huggingface.co/Supertone/supertonic-3/blob/724fb5abbf5502583fb520898d45929e62f02c0b/LICENSE |

The `supertonic` Python package (1.3.1) that runs it is MIT.

---

## Microsoft Edge WebView2 SDK

- Source: https://www.nuget.org/packages/Microsoft.Web.WebView2
- License: BSD-3-Clause
- Version used: 1.0.4443.33
- Usage: the mini window of the Windows tray. Its unchanged libraries
  (`Microsoft.Web.WebView2.*.dll`, `WebView2Loader.dll`) are part of the PC
  release package; the WebView2 runtime itself is not.

```
Copyright (C) Microsoft Corporation. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * The name of Microsoft Corporation, or the names of its contributors
may not be used to endorse or promote products derived from this
software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## openWakeWord feature models and Google speech_embedding

- Source: https://github.com/dscripka/openWakeWord (release v0.5.1)
- License: Apache License 2.0, http://www.apache.org/licenses/LICENSE-2.0
- Files, unchanged: `wakeword/model/melspectrogram.onnx` (Copyright David
  Scripka) and `wakeword/model/embedding_model.onnx`, the ONNX conversion of
  Google's `speech_embedding` model (Copyright Google LLC,
  https://www.kaggle.com/models/google/speech-embedding, Apache-2.0)
- Usage: turn microphone audio into features for the "Hey Shadow" wake word
  (`wakeword/README.md`), on the PC tray, in the Android app and in the settings.

Licensed under the Apache License, Version 2.0 (the "License"); you may not use
these files except in compliance with the License. You may obtain a copy of the
License at the address above. Unless required by applicable law or agreed to in
writing, software distributed under the License is distributed on an "AS IS"
BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and limitations
under the License.

None of openWakeWord's own wake word models are used or included.

## ONNX Runtime

- Source: https://github.com/microsoft/onnxruntime
- License: MIT
- Usage: runs the wake word models: `onnxruntime-web` (WebAssembly) in the UI
  bundle and the Android app, the native library in the Windows tray.
  The tray's packages: `Microsoft.ML.OnnxRuntime` 1.32.0 (its own third-party
  notices: `ThirdPartyNotices.txt` in the package and the repository above) and
  `System.Numerics.Tensors` 9.0.0 (MIT, the same text with "Copyright (c) .NET
  Foundation and Contributors"), unchanged.

```
MIT License

Copyright (c) Microsoft Corporation

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
