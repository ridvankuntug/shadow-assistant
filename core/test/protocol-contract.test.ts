/**
 * Protocol contract, Core side (docs/02 "Protocol examples"): the example frames match and cover
 * core/src/protocol.ts, pass the Core's parsers, and protocol/examples.json is up to date.
 * The UI side is ui/src/protocol/contract.test.ts.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import { checkExamples } from "../../protocol/contract.mjs";
import { parseClientFrame, parseDevClientFrame } from "../src/protocol.js";
import { EXAMPLES_FILE, PROTOCOL_EXAMPLES, renderExamples } from "./protocol-examples.js";

const file = new URL("../src/protocol.ts", import.meta.url);

for (const [type, examples] of [
  ["ClientFrame", PROTOCOL_EXAMPLES.clientToCore],
  ["DevClientFrame", PROTOCOL_EXAMPLES.devLinkToCore],
  ["ServerFrame", PROTOCOL_EXAMPLES.coreToClient],
] as const) {
  test(`protocol examples match and cover ${type}`, () => {
    const { typeErrors, missing } = checkExamples({ ts, file, type, examples });
    assert.deepEqual(typeErrors, {}, `examples that are not a valid ${type}`);
    assert.deepEqual(missing, [], `parts of ${type} without an example; add one in core/test/protocol-examples.ts`);
  });
}

test("the Core's parsers accept every example a client may send, unchanged", () => {
  const check = (parse: typeof parseClientFrame | typeof parseDevClientFrame, examples: Record<string, object>) => {
    for (const [name, frame] of Object.entries(examples)) {
      const r = parse(JSON.stringify(frame));
      assert.ok(r.ok, `${name}: ${r.ok ? "" : r.message}`);
      // Through JSON: the parser may leave an absent field as `undefined`.
      assert.deepEqual(JSON.parse(JSON.stringify(r.frame)), frame, name);
    }
  };
  check(parseClientFrame, PROTOCOL_EXAMPLES.clientToCore);
  check(parseDevClientFrame, PROTOCOL_EXAMPLES.devLinkToCore);
});

test("protocol/examples.json is up to date", () => {
  // A checkout may have CRLF line ends; only the content counts.
  const committed = readFileSync(EXAMPLES_FILE, "utf8").replaceAll("\r\n", "\n");
  assert.ok(
    committed === renderExamples(),
    "protocol/examples.json differs from core/test/protocol-examples.ts. Do not edit it by hand: run `npm run protocol:examples` in core/, then the tests of core/ and ui/.",
  );
});
