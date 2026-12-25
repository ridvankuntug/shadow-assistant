import assert from "node:assert/strict";
import { test } from "node:test";
import { isPhantomText } from "../src/phantom-text.js";

test("a known subtitle credit alone is no speech, however it is written", () => {
  for (const text of [
    "Altyazı M.K.",
    " altyazı m.k ",
    "ALTYAZI M.K.",
    "Altyazi MK",
    "altyazi\u0307 M.K.", // i + combining dot
    "Alt yazı: M. K.",
    "Altyazı M.K. Altyazı M.K.",
    "Subtitles by the Amara.org community",
    "SUBTITLES BY THE AMARA.ORG COMMUNITY",
  ]) {
    assert.equal(isPhantomText(text), true, text);
  }
});

test("real speech is never taken for one", () => {
  for (const text of [
    "",
    "Altyazı",
    "Altyazıyı aç",
    "Altyazı M.K. ne demek?",
    "Altyazı MK'dan.",
    "Altyazı MK’yı",
    "Işığı kapat. Altyazı M.K.",
    "Teşekkürler.",
    "İzlediğiniz için teşekkür ederim.",
    "Abone olmayı unutmayın.",
  ]) {
    assert.equal(isPhantomText(text), false, text);
  }
});
