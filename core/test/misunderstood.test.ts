import assert from "node:assert/strict";
import { test } from "node:test";
import { MISUNDERSTOOD_PHRASES, parseMisunderstood } from "../src/misunderstood.js";

test("every phrase matches, in Turkish and ASCII letters, any case and punctuation", () => {
  for (const p of MISUNDERSTOOD_PHRASES) {
    assert.equal(parseMisunderstood(p), true, p);
    assert.equal(parseMisunderstood(`${p.toLocaleUpperCase("tr-TR")}!`), true, `${p} upper`);
    assert.equal(parseMisunderstood(`  ${p}.  `), true, `${p} spaced`);
  }
  assert.equal(parseMisunderstood("yanlis anladin"), true);
  assert.equal(parseMisunderstood("YANLIS ANLADIN"), true);
  assert.equal(parseMisunderstood("Yanlış anladın."), true);
  assert.equal(parseMisunderstood("beni yanlis duydun?"), true);
  assert.equal(parseMisunderstood("oyle demedim"), true);
  assert.equal(parseMisunderstood("Ben öyle demedim..."), true);
  assert.equal(parseMisunderstood("yanlis anlasildi"), true);
});

test("longer utterances containing a phrase, other text and yes/no answers do not match", () => {
  assert.equal(parseMisunderstood("yanlış anladın, salonu kapat"), false);
  assert.equal(parseMisunderstood("hayır yanlış anladın"), false);
  assert.equal(parseMisunderstood("yanlış"), false);
  assert.equal(parseMisunderstood("anladın"), false);
  assert.equal(parseMisunderstood("evet"), false);
  assert.equal(parseMisunderstood("hayır"), false);
  assert.equal(parseMisunderstood("tamam"), false);
  assert.equal(parseMisunderstood(""), false);
  assert.equal(parseMisunderstood("   ...  "), false);
  assert.equal(parseMisunderstood(undefined as unknown as string), false);
});
