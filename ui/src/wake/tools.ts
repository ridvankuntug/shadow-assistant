/** Everything of the wake word that is only loaded where it is used: import this module with `import()`. */
import info from "../../../wakeword/model/hey_shadow.json";
import { openCapture } from "./capture.ts";
import { wakeEngine } from "./engine.ts";
import type { ModelInfo } from "./head.ts";
import type { Tools } from "./listener.ts";
import type { StudioTools } from "./studio.ts";
import { encodeWav, RATE } from "./wav.ts";

export const listenerTools: Tools = { listen: (o) => wakeEngine().listen(o), openCapture, encodeWav };

/** Any sound file the browser can read, as 16 kHz mono in the int16 range. */
async function decodeFile(file: Blob): Promise<Float32Array<ArrayBuffer>> {
  // decodeAudioData resamples to the rate of its context.
  const audio = await new OfflineAudioContext(1, 1, RATE).decodeAudioData(await file.arrayBuffer());
  const out = new Float32Array(audio.length);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const x = audio.getChannelData(c);
    for (let i = 0; i < out.length; i++) out[i] += (x[i] * 32767) / audio.numberOfChannels;
  }
  return out;
}

/** The models start only with the first training or trial (`engine`). */
export const studioTools: StudioTools = { model: info as ModelInfo, engine: wakeEngine, openCapture, decodeFile };
