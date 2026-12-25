/**
 * What is said after "Hey Shadow": from the detection, which comes when the phrase has just been said, until it has been
 * silent for a while, measured against a running noise floor (a fan may hum all the time). Pure; fed with the same steps
 * as the detector. The Windows tray uses the same times.
 */
import { RATE } from "./wav.ts";

export const END_SILENCE_S = 1.5;
/** Nothing said by then: the command is dropped. The user may first wait to see that it listens (a window that opens). */
export const NOTHING_SAID_S = 8;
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
/** The end of the phrase itself may still come: speech counts after this time, or after a first gap. */
const PHRASE_TAIL_S = 0.3;
const PHRASE_GAP_FRAMES = 0.1 * FRAMES_PER_S;
/** So much speech after that is a command. */
const SAID_FRAMES = 0.1 * FRAMES_PER_S;
/** The phrase alone leaves at most 0.2 s (measured): with more, a short word followed without a gap. Sent, after waiting for more. */
const PHRASE_FRAMES = 0.24 * FRAMES_PER_S;

/**
 * Heard while Shadow spoke: its voice goes on until the speech has stopped and the room is quiet. No sound counts as
 * speech this long, but it is kept in the recording (docs/20 "While Shadow speaks").
 */
export const OWN_VOICE_S = 0.5;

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
  private readonly parts: Float32Array[] = [];
  private samples = 0;
  /** Frames of speech since the detection, those of the command, and of silence since the last one. */
  private sound = 0;
  private said = 0;
  private gap = 0;
  private phraseOver = false;
  /** Speech in the last 5 frames, so a single click is no speech. */
  private window: boolean[] = [];
  /** End of the last speech, in samples. */
  private lastSpeech = 0;
  private readonly ownVoice: number;

  /** `overSpeech`: Shadow was speaking when the phrase was heard. */
  constructor(overSpeech = false) {
    this.ownVoice = overSpeech ? OWN_VOICE_S * RATE : 0;
  }

  push(pcm: Float32Array, speech: readonly boolean[]): CommandState {
    this.parts.push(pcm.slice());
    speech.forEach((s, i) => {
      this.window = [...this.window, s].slice(-5);
      const at = this.samples + (i + 1) * FRAME;
      if (at <= this.ownVoice) return;
      const speaks = this.window.filter(Boolean).length >= 3;
      this.gap = speaks ? 0 : this.gap + 1;
      this.phraseOver ||= at > PHRASE_TAIL_S * RATE || this.gap >= PHRASE_GAP_FRAMES;
      if (!speaks) return;
      this.sound++;
      if (this.phraseOver) this.said++;
      this.lastSpeech = at;
    });
    this.samples += pcm.length;
    const seconds = this.samples / RATE;
    if (seconds >= MAX_COMMAND_S) return this.finish();
    if (this.said >= SAID_FRAMES) return seconds - this.lastSpeech / RATE >= END_SILENCE_S ? "done" : "recording";
    return seconds >= NOTHING_SAID_S ? this.finish() : "recording";
  }

  /** Ended by the user or the time limit: whether there is something to send. */
  finish(): "done" | "nothing" {
    return this.said >= SAID_FRAMES || this.sound > PHRASE_FRAMES ? "done" : "nothing";
  }

  /** The command without the silence behind it. */
  pcm(): Float32Array<ArrayBuffer> {
    const length = Math.min(this.samples, this.lastSpeech + TAIL_S * RATE);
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
