import { describe, expect, it } from "vitest";
import { Command, Loudness, MAX_COMMAND_S, type CommandState } from "./command.ts";
import { concat, noise, STEP } from "./model.ts";
import { decodeWav, encodeWav, RATE } from "./wav.ts";

/** A humming fan, as loud as asked, with a little hiss. */
function hum(seconds: number, level: number): Float32Array {
  const out = noise(Math.round(seconds * RATE), level * 0.05, 9);
  for (let i = 0; i < out.length; i++) out[i] += level * Math.sin((2 * Math.PI * 100 * i) / RATE);
  return out;
}
/** Something like a syllable every 250 ms. */
function speech(seconds: number, level: number): Float32Array {
  const out = noise(Math.round(seconds * RATE), level, 4);
  for (let i = 0; i < out.length; i++) out[i] *= Math.abs(Math.sin((Math.PI * i) / (RATE / 4)));
  return out;
}
const over = (a: Float32Array, b: Float32Array) => a.map((v, i) => v + (b[i] ?? 0));

/** `room` runs for 3 s before the detection; then `said` on top of it. */
function run(room: (s: number) => Float32Array, said: Float32Array, seconds: number, overSpeech = false) {
  const loudness = new Loudness();
  const before = room(3);
  for (let at = 0; at + STEP <= before.length; at += STEP) loudness.push(before.slice(at, at + STEP));
  const command = new Command(overSpeech);
  const after = over(room(seconds), said);
  let state: CommandState = "recording";
  let at = 0;
  for (; at + STEP <= after.length && state === "recording"; at += STEP) {
    const step = after.slice(at, at + STEP);
    state = command.push(step, loudness.push(step));
  }
  return { state, at: at / RATE, seconds: command.pcm().length / RATE };
}

describe("the command after the phrase", () => {
  for (const [name, level] of [["a quiet room", 4], ["a loud fan", 900]] as const) {
    const room = (s: number) => hum(s, level);
    it(`ends 1.5 s after the last word in ${name}`, () => {
      const r = run(room, speech(2.5, 4000), 12);
      expect(r.state).toBe("done");
      expect(r.at).toBeGreaterThan(3.8);
      expect(r.at).toBeLessThan(4.3);
      // The words from the first one on, a short end.
      expect(r.seconds).toBeGreaterThan(2.4);
      expect(r.seconds).toBeLessThan(3);
    });
    it(`is dropped after 8 s when nothing is said in ${name}`, () => {
      const r = run(room, speech(0.15, 4000), 12); // the end of the phrase itself
      expect(r).toMatchObject({ state: "nothing", at: 8 });
    });
    it(`waits for a user who first looks whether it listens in ${name}`, () => {
      // The end of the phrase, five seconds, the command.
      const r = run(room, concat([speech(0.2, 4000), new Float32Array(RATE * 5), speech(1, 4000)]), 14);
      expect(r.state).toBe("done");
      expect(r.at).toBeGreaterThan(7.5);
      expect(r.seconds).toBeGreaterThan(6);
    });
    it(`a single short word is a command in ${name}`, () => {
      const r = run(room, concat([new Float32Array(RATE), speech(0.25, 4000)]), 12);
      expect(r.state).toBe("done");
      expect(r.at).toBeLessThan(3.2);
    });
  }

  it("Shadow's own voice that is still heard after the detection is no command, but stays in the recording", () => {
    const room = (s: number) => hum(s, 4);
    const own = speech(0.45, 4000);
    expect(run(room, own, 12, true)).toMatchObject({ state: "nothing", at: 8 });
    expect(run(room, own, 12).state).toBe("done"); // without it, as before
    // The user waits, then speaks: not ended before that.
    const later = run(room, concat([own, new Float32Array(RATE * 3), speech(1, 4000)]), 14, true);
    expect(later.state).toBe("done");
    expect(later.at).toBeGreaterThan(5);
    // In one breath: whole, from the detection on.
    const breath = run(room, speech(1.4, 4000), 14, true);
    expect(breath.state).toBe("done");
    expect(breath.seconds).toBeGreaterThan(1.5);
  });

  it("a pause between words does not end it", () => {
    const said = concat([speech(1, 4000), new Float32Array(RATE * 1.2), speech(1, 4000)]);
    const r = run((s) => hum(s, 4), said, 12);
    expect(r.state).toBe("done");
    expect(r.at).toBeGreaterThan(4.5);
  });

  it("is sent after 30 s at the latest", () => {
    const r = run((s) => hum(s, 4), speech(40, 4000), 40);
    expect(r).toMatchObject({ state: "done", at: MAX_COMMAND_S });
  });
});

describe("wav", () => {
  it("round trip, clipped at the int16 range", () => {
    const wav = encodeWav(Float32Array.from([0, 1.4, -1.6, 40_000, -40_000]));
    expect([...decodeWav(wav)]).toEqual([0, 1, -2, 32767, -32768]);
  });
  it("refuses anything else", () => {
    expect(() => decodeWav(new Uint8Array(100))).toThrow();
    const stereo = encodeWav(new Float32Array(4));
    stereo[22] = 2;
    expect(() => decodeWav(stereo)).toThrow();
  });
});
