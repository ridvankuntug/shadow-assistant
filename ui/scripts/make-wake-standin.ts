/** Writes wakeword/test-model/ (src/wake/standIn.ts): `npm run wake:standin`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { DIM, FRAMES, logitsOf, rowsOf, sha256, standInClip, standInHead, standInNetwork, streamed } from "../src/wake/standIn.ts";
import { loadWith } from "../src/wake/testModel.ts";
import { encodeWav } from "../src/wake/wav.ts";

const folder = new URL("../../wakeword/test-model/", import.meta.url);
mkdirSync(folder, { recursive: true });
const write = (name: string, content: string | Uint8Array) => writeFileSync(new URL(name, folder), content);

const network = standInNetwork();
const shape = { version: "stand-in", sha256: sha256(network), dim: DIM, frames: FRAMES };
const model = await loadWith({ head: Uint8Array.from(network), info: { ...shape, weights: [], bias: 0, threshold: 0.5, negatives: 0 }, negatives: new Int8Array(0) });
const { negatives, ...head } = await standInHead(model);
const clip = standInClip();

write("hey_shadow.onnx", network);
write("hey_shadow.json", `${JSON.stringify({ ...shape, ...head, threshold: 0.5, negatives: negatives.length / DIM })}\n`);
write("negatives.i8", negatives);
write("fixture.wav", encodeWav(clip));
const logits = logitsOf(rowsOf(await model.analyse(clip)), head);
const stream = logitsOf(await streamed(model, clip), head);
write("fixture.json", `${JSON.stringify({ logits, stream })}\n`);
console.log("whole ", logits.map((v) => v.toFixed(1)).join(" "));
console.log("stream", stream.map((v) => v.toFixed(1)).join(" "));
