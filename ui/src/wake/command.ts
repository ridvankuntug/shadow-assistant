/**
 * What is said after "Hey Shadow": from shortly before the detection until it has been silent for a while, measured
 * against a running noise floor (a fan may hum all the time). Pure; fed with the same steps as the detector.
 */
import { RATE } from "./wav.ts";

/** The phrase is heard 0.46-0.74 s after it begins (measured); the Windows tray uses the same. */
export const PRE_ROLL_S = 0.8;
export const END_SILENCE_S = 1.5;
/** Nothing said by then: the command is dropped. */
export const NOTHING_SAID_S = 5;
export const MAX_COMMAND_S = 30;
/** Kept behind the last word. */
const TAIL_S = 0.4;

const FRAME = 320; // 20 ms
const FRAMES_PER_S = RATE / FRAME;
/** The noise floor is the 15th percentile of the last 5 s. */
const FLOOR_FRAMES = 5 * FRAMES_PER_S;
const FLOOR_PERCENTILE = 0.15;
const SPEECH_ABOVE_FLOOR_DB = 9;
/** Below this it is never speech (a microphone that gives almost nothing). */
const MIN_SPEECH_DB = 12;
/** Speech in total after the detection that makes a command: more than the end of the phrase itself. */
const SAID_FRAMES = Math.round(0.3 * FRAMES_PER_S);

/** Loudness per frame and the noise floor; runs all the time, so the floor is known when a command starts. */
export class Loudness {
  private readonly recent: number[] = [];
  private last = 0;

  /** Whether each 20 ms of `pcm` (whole frames) is speech. */
  push(pcm: Float32Array): boolean[] {
    const out: boolean[] = [];
    for (let at = 0; at + FRAME <= pcm.length; at += FRAME) {
      let sum = 0;
      for (let i = at; i < at + FRAME; i++) {
        // Pre-emphasis: hum and rumble count little, speech keeps its consonants.
        const d = pcm[i] - 0.95 * this.last;
        this.last = pcm[i];
        sum += d * d;
      }
      const db = 10 * Math.log10(sum / FRAME + 1);
      this.recent.push(db);
      if (this.recent.length > FLOOR_FRAMES) this.recent.shift();
      out.push(db > Math.max(this.floor() + SPEECH_ABOVE_FLOOR_DB, MIN_SPEECH_DB));
    }
    return out;
  }

  private floor(): number {
    const sorted = [...this.recent].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * FLOOR_PERCENTILE)];
  }
}

export type CommandState = "recording" | "done" | "nothing";

export class Command {
  private readonly parts: Float32Array[];
  private readonly preRoll: number;
  private samples = 0;
  private said = 0;
  /** Speech in the last 5 frames, so a single click is no speech. */
  private window: boolean[] = [];
  /** End of the last speech, in samples after the detection. */
  private lastSpeech = 0;

  /** `before`: the sound before the detection, at least the pre-roll. */
  constructor(before: Float32Array) {
    this.preRoll = Math.min(before.length, PRE_ROLL_S * RATE);
    this.parts = [before.slice(before.length - this.preRoll)];
  }

  push(pcm: Float32Array, speech: readonly boolean[]): CommandState {
    this.parts.push(pcm.slice());
    speech.forEach((s, i) => {
      this.window = [...this.window, s].slice(-5);
      if (this.window.filter(Boolean).length < 3) return;
      this.said++;
      this.lastSpeech = this.samples + (i + 1) * FRAME;
    });
    this.samples += pcm.length;
    const seconds = this.samples / RATE;
    if (seconds >= MAX_COMMAND_S) return this.finish();
    if (this.said >= SAID_FRAMES) return seconds - this.lastSpeech / RATE >= END_SILENCE_S ? "done" : "recording";
    return seconds >= NOTHING_SAID_S ? "nothing" : "recording";
  }

  /** Ended by the user or the time limit: whether there is something to send. */
  finish(): "done" | "nothing" {
    return this.said >= SAID_FRAMES ? "done" : "nothing";
  }

  /** The command without the silence behind it. */
  pcm(): Float32Array<ArrayBuffer> {
    const length = this.preRoll + Math.min(this.samples, this.lastSpeech + TAIL_S * RATE);
    const out = new Float32Array(length);
    let at = 0;
    for (const p of this.parts) {
      if (at >= length) break;
      out.set(p.subarray(0, length - at), at);
      at += p.length;
    }
    return out;
  }
}
