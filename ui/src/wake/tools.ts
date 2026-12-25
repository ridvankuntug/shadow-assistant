/** Everything of the wake word that is only loaded where it is used: import this module with `import()`. */
import type { AssistantController } from "../assistant/controller.ts";
import type { WakewordModel } from "../protocol/types.ts";
import { openCapture } from "./capture.ts";
import { wakeEngine } from "./engine.ts";
import type { Tools } from "./listener.ts";
import { modelParts } from "./modelParts.ts";
import type { StudioTools } from "./studio.ts";
import { encodeWav, RATE } from "./wav.ts";

type Api = Pick<AssistantController["wakeword"], "model">;

/** The engine for the model the Core named; its files come from the cache or from the Core. */
const engineFrom = (api: Api) => (model: WakewordModel) => wakeEngine(model, (info) => modelParts(info, api.model));

export const listenerTools = (api: Api): Tools => ({ engine: engineFrom(api), openCapture, encodeWav });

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
export const studioTools = (api: Api): StudioTools => ({ engine: engineFrom(api), openCapture, decodeFile });
