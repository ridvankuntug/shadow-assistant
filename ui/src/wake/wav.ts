/** 16 kHz mono 16-bit WAV, the one format of the wake word (docs/20): samples are floats in the int16 range. */

export const RATE = 16_000;
const HEADER = 44;

export function encodeWav(pcm: Float32Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(HEADER + pcm.length * 2);
  const v = new DataView(out.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  };
  text(0, "RIFF");
  v.setUint32(4, 36 + pcm.length * 2, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, RATE, true);
  v.setUint32(28, RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(HEADER + i * 2, Math.max(-32768, Math.min(32767, Math.round(pcm[i]))), true);
  return out;
}

/** The samples of such a file; throws for any other. */
export function decodeWav(bytes: Uint8Array): Float32Array<ArrayBuffer> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const name = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || name(0) !== "RIFF" || name(8) !== "WAVE") throw new Error("not a WAV file");
  let format = false;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = v.getUint32(at + 4, true);
    const body = at + 8;
    if (name(at) === "fmt " && body + 16 <= bytes.length) {
      format = v.getUint16(body, true) === 1 && v.getUint16(body + 2, true) === 1 && v.getUint32(body + 4, true) === RATE && v.getUint16(body + 14, true) === 16;
    } else if (name(at) === "data") {
      if (!format) break;
      const n = Math.floor((Math.min(body + size, bytes.length) - body) / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getInt16(body + i * 2, true);
      return out;
    }
    at = body + size + (size % 2);
  }
  throw new Error("not a 16 kHz mono 16-bit WAV file");
}
