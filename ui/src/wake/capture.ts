/** The microphone as 16 kHz steps for the wake word (docs/20); only while something listens or records. */
import workletUrl from "./captureWorklet.js?url&no-inline";
import { RATE } from "./wav.ts";

export type Capture = { stop(): void };

/**
 * `to`: where the steps go, a worker's port, so the page's own work never delays them. `onEnded`: the microphone was
 * taken away (unplugged, permission withdrawn); it is closed then. Rejects with the browser's DOMException.
 */
export async function openCapture(to: MessagePort, onEnded: () => void): Promise<Capture> {
  if (!navigator.mediaDevices?.getUserMedia) throw new DOMException("no microphone here", "NotSupportedError");
  // As the training recordings: nothing "improves" the voice. Also while Shadow speaks: its own voice hardly ever wakes it
  // (docs/20), and the app plays it outside of the page, where the page's echo cancellation does not reach.
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  let context: AudioContext | null = null;
  // Not fired by our own `stop()`.
  let ended = false;
  let opened = false;
  const stop = () => {
    for (const t of stream.getTracks()) t.stop();
    void context?.close().catch(() => {});
    context = null;
  };
  for (const t of stream.getAudioTracks()) {
    t.onended = () => {
      ended = true;
      if (!opened) return;
      stop();
      onEnded();
    };
  }
  try {
    context = new AudioContext({ sampleRate: RATE });
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "shadow-wake-capture", { numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit" });
    node.port.postMessage(to, [to]);
    context.createMediaStreamSource(stream).connect(node);
    void context.resume().catch(() => {});
    if (ended) throw new DOMException("the microphone is gone", "NotReadableError");
    opened = true;
  } catch (err) {
    stop();
    throw err;
  }
  return { stop };
}
