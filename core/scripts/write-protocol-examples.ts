/** Writes protocol/examples.json from core/test/protocol-examples.ts: `npm run protocol:examples` (in core/). */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EXAMPLES_FILE, renderExamples } from "../test/protocol-examples.js";

writeFileSync(EXAMPLES_FILE, renderExamples());
console.log(`written: ${fileURLToPath(EXAMPLES_FILE)}`);
