/**
 * T35.2: the series list (series.ts, series-tool.ts): link parser, store, the write gate alone and
 * through a real Session and gateway (the model is a fake that makes scripted calls). Every name,
 * id and link is made up.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentRunner } from "../src/agent.js";
import { ConversationLog } from "../src/conversation-log.js";
import { McpGateway, type GatewayToolResult } from "../src/mcp-gateway.js";
import { GATE_SUMMARY_SUFFIX, PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { PassthroughRouter } from "../src/router.js";
import { parseSeriesLink, SERIES_LIST, SERIES_REMOVE, SERIES_SAVE, SERIES_SERVICE, seriesGate, SeriesStore } from "../src/series.js";
import { SERIES_TEXT, seriesService } from "../src/series-tool.js";
import { Session } from "../src/session.js";

const base = mkdtempSync(join(tmpdir(), "shadow-series-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});
let dirs = 0;
const newDir = () => {
  const dir = join(base, `d${++dirs}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const PRIME_ID = "0TESTTESTTEST01";
const PRIME = `https://www.primevideo.com/detail/${PRIME_ID}`;
const ANIZIUM = "https://anizium.co/anime/12345";

// ------------------------------------------------------------------ links

test("links: the accepted forms give only the service and the id", () => {
  for (const url of [ANIZIUM, `${ANIZIUM}/`, `${ANIZIUM}?u=777`, "https://www.anizium.co/anime/12345", "https://anizium.co/watch/12345?season=1&episode=2&u=777", ` ${ANIZIUM} `]) {
    assert.deepEqual(parseSeriesLink(url), { service: "anizium", titleId: "12345" }, url);
  }
  for (const url of [
    PRIME,
    `${PRIME}/`,
    `${PRIME}?autoplay=1`,
    `${PRIME}/ref=atv_hm_1?jic=8`,
    `https://primevideo.com/detail/${PRIME_ID}`,
    `https://www.primevideo.com/region/eu/detail/${PRIME_ID}/ref=x_y`,
    `https://www.primevideo.com/-/tr/detail/${PRIME_ID}`,
    `https://www.primevideo.com/region/eu/-/tr/detail/${PRIME_ID}`,
  ]) {
    assert.deepEqual(parseSeriesLink(url), { service: "prime_video", titleId: PRIME_ID }, url);
  }
});

test("links: everything else is refused", () => {
  for (const url of [
    "",
    "12345",
    "anizium.co/anime/12345",
    "http://anizium.co/anime/12345",
    "javascript:alert(1)//https://anizium.co/anime/12345",
    "https://anizium.co.example.org/anime/12345",
    "https://notanizium.co/anime/12345",
    "https://anizium.co@example.org/anime/12345",
    "https://user@anizium.co/anime/12345",
    "https://anizium.co:8443/anime/12345",
    "https://example.org/https://anizium.co/anime/12345",
    "https://example.org/?x=https://anizium.co/anime/12345",
    "https://anızium.co/anime/12345",
    "https://anizium.co/anime/12345%2F..%2Fx",
    "https://anizium.co/anime/12345/../x",
    "https://anizium.co/anime\\12345",
    "https://anizium.co/anime/",
    "https://anizium.co/search?value=x",
    `https://anizium.co/anime/${"1".repeat(65)}`,
    `${ANIZIUM} ${ANIZIUM}`,
    `${ANIZIUM}?${"a".repeat(3000)}`,
    `https://primevideo.com.example.org/detail/${PRIME_ID}`,
    `https://www.primevideo.com/detail%2F${PRIME_ID}`,
    `https://www.primevideo.com/detail/${PRIME_ID.toLowerCase()}`,
    `https://www.primevideo.com/detail/${PRIME_ID}/other`,
    "https://www.primevideo.com/search?phrase=x",
    `https://www.hbomax.com/detail/${PRIME_ID}`,
  ]) {
    assert.equal(parseSeriesLink(url), undefined, url);
  }
});

// ------------------------------------------------------------------ store

test("store: round trip, replace by name, a kept or replaced id, remove", async () => {
  const dir = newDir();
  const store = new SeriesStore({ dir, now: () => Date.parse("2026-12-24T10:00:00Z") });
  await store.load();
  assert.deepEqual(store.list(), []);
  const r = await store.save({ name: " Yıldız   Yolcusu ", service: "anizium", titleId: "12345" });
  assert.ok(r.ok && !r.updated);
  const saved = { name: "Yıldız Yolcusu", key: "yildiz yolcusu", service: "anizium", titleId: "12345", createdAt: "2026-12-24T10:00:00.000Z" };
  assert.deepEqual(r.entry, saved);
  assert.deepEqual(JSON.parse(readFileSync(store.file, "utf8")), { version: 1, series: [saved] });

  // Same service without a link: the id stays; a new id replaces it; another service drops it.
  assert.deepEqual(await store.save({ name: "yıldız yolcusu", service: "anizium" }).then((x) => x.ok && [x.updated, x.entry.titleId]), [true, "12345"]);
  assert.deepEqual(await store.save({ name: "Yıldız Yolcusu", service: "anizium", titleId: "678" }).then((x) => x.ok && x.entry.titleId), "678");
  assert.deepEqual(await store.save({ name: "Yıldız Yolcusu", service: "prime_video" }).then((x) => x.ok && x.entry.titleId), undefined);
  assert.equal(store.list()?.length, 1);

  const again = new SeriesStore({ dir });
  await again.load();
  assert.deepEqual(again.list(), store.list());
  assert.equal((await again.remove("yildiz yolcusu")).ok, true);
  assert.deepEqual(await again.remove("yildiz yolcusu"), { ok: false, reason: "unknown" });
  assert.deepEqual(again.list(), []);
});

test("store: bad names and ids, the cap (an update still works), a corrupt file moved aside; no name in a log", async () => {
  const dir = newDir();
  const logs: string[] = [];
  const store = new SeriesStore({ dir, max: 2, log: (m) => logs.push(m) });
  for (const name of ["", "  ", "!!!", "x".repeat(121)]) assert.deepEqual(await store.save({ name, service: "anizium" }), { ok: false, reason: "invalid" });
  assert.deepEqual(await store.save({ name: "Bir", service: "anizium", titleId: "a/b" }), { ok: false, reason: "invalid" });
  assert.deepEqual(await store.save({ name: "Bir", service: "hbo_max", titleId: "123" }), { ok: false, reason: "invalid" });
  await Promise.all([store.save({ name: "Gizli Bir", service: "anizium" }), store.save({ name: "Gizli İki", service: "hbo_max" })]);
  assert.deepEqual(await store.save({ name: "Gizli Üç", service: "anizium" }), { ok: false, reason: "cap" });
  assert.equal((await store.save({ name: "Gizli Bir", service: "prime_video" })).ok, true);
  assert.equal(store.list()?.length, 2);

  for (const text of ["{ broken", JSON.stringify({ version: 1, series: [{ name: "Gizli", key: "gizli", service: "anizium", titleId: "../x", createdAt: "2026-12-24T10:00:00Z" }] })]) {
    const bad = newDir();
    writeFileSync(join(bad, "list.json"), text);
    const s = new SeriesStore({ dir: bad, log: (m) => logs.push(m) });
    await s.load();
    assert.deepEqual(s.list(), []);
    assert.ok(readdirSync(bad).some((f) => f !== "list.json"), "moved aside");
  }
  assert.ok(logs.length >= 3);
  assert.ok(logs.every((l) => !/gizli/i.test(l)));
});

test("lookup: the whole name with case suffixes, never a part or a guess; several entries stay ambiguous", async () => {
  const store = new SeriesStore({ dir: newDir() });
  for (const name of ["Yıldız Yolcusu", "Masa", "Masada", "Kaya", "Kayan"]) await store.save({ name, service: "anizium" });
  const name = (s: string) => {
    const r = store.lookup(s);
    return r.status === "ok" ? r.entry.name : r.status;
  };
  for (const s of ["Yıldız Yolcusu", "yıldız yolcusunu", "Yıldız Yolcusu'nu", "YILDIZ YOLCUSU"]) assert.equal(name(s), "Yıldız Yolcusu", s);
  assert.equal(name("Masada"), "Masada", "the exact name wins");
  assert.equal(name("masayı"), "Masa");
  assert.equal(name("kayanı"), "ambiguous", "Kaya or Kayan");
  for (const s of ["Yıldız", "Yolcusu", "Yıldız Yolcuları", "Yıldız Yolcusu 2", ""]) assert.equal(name(s), "none", s);
});

// ------------------------------------------------------------------ the write gate

const NAME = "Yıldız Yolcusu";
const save = (utterance: string, link?: string) => seriesGate(SERIES_SAVE, { name: NAME, ...(link !== undefined ? { link } : {}) }, utterance);
const remove = (utterance: string) => seriesGate(SERIES_REMOVE, { name: NAME }, utterance);

test("gate: the user's own request runs without a card", () => {
  for (const s of [
    "Yıldız Yolcusu'nu dizi listeme ekle, Anizium'da",
    "yıldız yolcusunu listeme ekler misin",
    "Yıldız Yolcusu'nu dizi listeme eklemeni istiyorum",
    "Dizi listeme Yıldız Yolcusu'nu kaydet",
  ]) {
    assert.equal(save(s), undefined, s);
  }
  assert.equal(save(`Yıldız Yolcusu'nu dizi listeme ekle ${ANIZIUM}?u=777.`, ANIZIUM), undefined);
  for (const s of ["Yıldız Yolcusu'nu listemden çıkar", "yıldız yolcusunu listeden siler misin", "Yıldız Yolcusu'nu dizi listemden kaldır"]) assert.equal(remove(s), undefined, s);
  // The words of the title are not read as a negation.
  assert.equal(seriesGate(SERIES_SAVE, { name: "Asla Silme" }, "Asla Silme'yi listeme ekle"), undefined);
});

test("gate: another text, a negation, a quote, the other change or a link the user did not give asks", () => {
  for (const s of [
    "",
    "evet",
    "Yıldız Yolcusu hakkında internette ne yazıyor bak",
    "notlarımı oku",
    "Ay Işığı'nı dizi listeme ekle",
    "Yıldız Yolcusu'nu dizi listeme ekleme",
    "Yıldız Yolcusu'nu eklemeni istemiyorum",
    "Yıldız Yolcusu'nu ekle demedim",
    "Yıldız Yolcusu'nu listeme ekledim",
    "Yıldız Yolcusu'nu listemden çıkar",
    "Yıldız Yolcusu'nu çıkar, Ay Işığı'nı ekle",
  ]) {
    assert.equal(save(s), "not_own_words", s);
  }
  assert.equal(save("Yıldız Yolcusu'nu dizi listeme ekle", ANIZIUM), "not_own_words", "the link is not the user's");
  assert.equal(save("Yıldız Yolcusu'nu dizi listeme ekle https://anizium.co/anime/999", ANIZIUM), "not_own_words");
  for (const s of ["Yıldız Yolcusu'nu listemden çıkarma", "Yıldız Yolcusu'nu listeme ekle", "listemi temizle"]) assert.equal(remove(s), "not_own_words", s);
});

// ------------------------------------------------------------------ session + gateway

async function harness() {
  const dir = newDir();
  const store = new SeriesStore({ dir: join(dir, "series") });
  await store.load();
  const svc = seriesService(store);
  const gateway = new McpGateway({ sources: [svc.source] });
  let next: { tool: string; args: Record<string, unknown> } | undefined;
  let result: GatewayToolResult | undefined;
  const agent: AgentRunner = {
    async runTurn(req, cb) {
      if (next) result = await gateway.call(SERIES_SERVICE, next.tool, next.args, req.canUseTool, { signal: req.signal ?? new AbortController().signal });
      cb.onDelta("ok");
      return { text: "ok", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
    },
  };
  const cards: string[] = [];
  let answer = false;
  const passthrough = new PassthroughRouter("m1");
  const session: Session = new Session(
    {
      agent,
      policy: new PermissionPolicy([svc.def], { readOnly: false }),
      router: { route: () => passthrough.route(), onUsage: () => {} },
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 2_000,
    },
    { sessionId: `s${dirs}`, device: "phone" },
    (f: ServerFrame) => {
      if (f.type !== "confirm_request") return;
      cards.push(f.summary);
      setImmediate(() => void session.handle({ type: "confirm_response", requestId: f.requestId, approved: answer }));
    },
  );
  open.push(session);
  let turn = 0;
  return {
    store,
    cards,
    approve: (v: boolean) => void (answer = v),
    say: async (text: string, tool: string, args: Record<string, unknown> = {}) => {
      next = { tool, args };
      result = undefined;
      await session.handle({ type: "user_text", id: `t${++turn}`, text });
      return { text: result?.content[0]?.text ?? "", isError: result?.isError === true };
    },
  };
}

test("end to end: save, list and remove in the user's own words, without a card and without a PC", async () => {
  const h = await harness();
  assert.match((await h.say("dizi listemde ne var", SERIES_LIST)).text, /boş/);
  const saved = await h.say(`Yıldız Yolcusu'nu dizi listeme ekle, Anizium'da ${ANIZIUM}?u=777`, SERIES_SAVE, { name: NAME, service: "anizium", link: `${ANIZIUM}?u=777` });
  assert.equal(saved.isError, false);
  assert.equal(h.store.list()?.[0]?.titleId, "12345");
  assert.ok(!readFileSync(h.store.file, "utf8").includes("777"), "the account number is not stored");
  assert.match((await h.say("dizi listemde ne var", SERIES_LIST)).text, /Yıldız Yolcusu \(Anizium\)/);
  assert.equal((await h.say("Yıldız Yolcusu'nu listemden çıkar", SERIES_REMOVE, { name: NAME })).isError, false);
  assert.deepEqual(h.store.list(), []);
  assert.deepEqual(h.cards, []);
});

test("end to end: a call the current sentence did not ask for gets the card; a question too; a refusal changes nothing", async () => {
  const h = await harness();
  const args = { name: NAME, service: "anizium" };
  await h.say("Yıldız Yolcusu'nu dizi listeme ekle", SERIES_LIST);
  // The wish was in the earlier sentence, not in this one.
  await h.say("notlarımı oku", SERIES_SAVE, args);
  assert.deepEqual(h.store.list(), []);
  await h.say("Yıldız Yolcusu'nu listeme ekledin mi", SERIES_SAVE, args);
  assert.deepEqual(h.store.list(), []);
  assert.equal(h.cards.length, 2);
  assert.ok(h.cards[0]?.startsWith('"Yıldız Yolcusu" dizi listene eklensin mi? (Anizium)') && h.cards[0].endsWith(GATE_SUMMARY_SUFFIX.not_own_words));
  assert.ok(h.cards[1]?.endsWith(GATE_SUMMARY_SUFFIX.question_turn));
  h.approve(true);
  await h.say("evet onu", SERIES_SAVE, args);
  assert.equal(h.store.list()?.length, 1);
});

test("end to end: a refused link, a link of another service and an unknown name end without a card", async () => {
  const h = await harness();
  const bad = "https://example.org/anime/1";
  assert.equal((await h.say(`Yıldız Yolcusu'nu ekle ${bad}`, SERIES_SAVE, { name: NAME, service: "anizium", link: bad })).text, SERIES_TEXT.badLink);
  assert.equal((await h.say(`Yıldız Yolcusu'nu ekle ${PRIME}`, SERIES_SAVE, { name: NAME, service: "anizium", link: PRIME })).text, SERIES_TEXT.otherService("Anizium", "Prime Video"));
  assert.equal((await h.say("Yıldız Yolcusu'nu listemden çıkar", SERIES_REMOVE, { name: NAME })).text, SERIES_TEXT.notListed);
  assert.deepEqual(h.cards, []);
  assert.deepEqual(h.store.list(), []);
});
