/**
 * Runs on the audio thread (AudioWorklet, plain JavaScript: it is loaded as a file of its own). Sends the microphone
 * on as 80 ms steps, floats in the int16 range, to the port it was given.
 */
/* global registerProcessor, AudioWorkletProcessor */
const STEP = 1280;

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.out = null;
    this.step = new Float32Array(STEP);
    this.filled = 0;
    this.port.onmessage = (e) => {
      this.out = e.data;
    };
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!this.out || !channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.step[this.filled++] = channel[i] * 32767;
      if (this.filled < STEP) continue;
      this.out.postMessage(this.step, [this.step.buffer]);
      this.step = new Float32Array(STEP);
      this.filled = 0;
    }
    return true;
  }
}

registerProcessor("shadow-wake-capture", Capture);
