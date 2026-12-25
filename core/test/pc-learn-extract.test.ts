/** T37.3 (docs/11 "T37 / T17.11" decisions 4 and 5): which PC turns teach a phrasing, and what is kept of it. Generic names only. */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { z } from "zod";
import type { ObservedCall } from "../src/learn/extract.js";
import { checkPcTurn, extractPcPattern, type ObservedPcTurn, type PcRan } from "../src/learn/pc-extract.js";
import { McpGateway, type LocalTool } from "../src/mcp-gateway.js";
import { claimPcTarget, type PcRowTarget } from "../src/pc/direct.js";
import { loadRouterFile, parseRouterConfig, type PcLearnableTool, type PcTargetClaim } from "../src/router-config.js";
import { prepareNumbers } from "../src/numbers.js";
import { prepareText } from "../src/turkish.js";

const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const text = (s: string) => {
  const p = prepareText(s, cfg.fillers);
  return prepareNumbers(p) ?? p;
};

const ROWS: PcRowTarget[] = [
  { rowId: "p-steam", action: "open_app", kind: "app", id: "steam", label: "Steam", aliases: [] },
  { rowId: "p-chrome", action: "open_app", kind: "app", id: "chrome", label: "Google Chrome", aliases: ["chrome"] },
  { rowId: "p-remote", action: "open_app", kind: "app", id: "remote", label: "Chrome Uzaktan Masaüstü", aliases: [] },
  { rowId: "p-library", action: "open_app", kind: "app", id: "library", label: "Kitaplık", aliases: [] },
  { rowId: "p-dota", action: "play_game", kind: "steam", id: "570", label: "Dota 2", aliases: ["dota"] },
  { rowId: "p-mail", action: "open_site", kind: "site", id: "mail.example.org", label: "mail.example.org", aliases: ["posta"] },
  { rowId: "p-yt", action: "open_site", kind: "site", id: "youtube.com", label: "youtube.com", aliases: ["youtube"] },
  { rowId: "p-spot", action: "open_app", kind: "app", id: "spotify", label: "Spotify", aliases: [] },
  { rowId: "p-restart", action: "restart", kind: "system", id: "restart", label: "Bilgisayarı yeniden başlat", aliases: [] },
];
const claim: PcTargetClaim = (s, p) => claimPcTarget(s, ROWS, p);

const extract = (said: string, rowId = "p-steam", tool: PcLearnableTool = "pc_open_app", rows = ROWS) => {
  const r = extractPcPattern(text(said), { tool, rowId }, rows, (s, p) => claimPcTarget(s, rows, p), cfg);
  return r.ok ? r.value.tokens.join(" ") : `!${r.reason}`;
};

const call = (over: Partial<ObservedCall> = {}): ObservedCall => ({ service: "shadow-pc", tool: "pc_open_app", args: { app: "Steam" }, level: "write", allowed: true, isError: false, ...over });
const turn = (over: Partial<ObservedPcTurn> = {}): ObservedPcTurn => ({
  routedByDefault: true,
  completed: true,
  readOnly: false,
  wake: false,
  question: false,
  text: text("Steam'i açıver"),
  calls: [call()],
  toolUses: 1,
  ran: [{ tool: "pc_open_app", rowId: "p-steam" }],
  ...over,
});
const check = (over: Partial<ObservedPcTurn>, c = cfg) => {
  const r = checkPcTurn(turn(over), c);
  return r.ok ? r.value : r.reason;
};

test("one successful opening in an ordinary turn is evidence", () => {
  assert.deepEqual(check({}), { tool: "pc_open_app", rowId: "p-steam" });
  for (const tool of ["pc_play_game", "pc_open_site"]) assert.deepEqual(check({ calls: [call({ tool })], ran: [{ tool, rowId: "p-x" }] }), { tool, rowId: "p-x" });
});

test("every other turn is not", () => {
  const cases: Array<[string, Partial<ObservedPcTurn>]> = [
    ["not_default", { routedByDefault: false }],
    ["not_done", { completed: false }],
    ["read_only", { readOnly: true }],
    ["wake", { wake: true }],
    ["question", { question: true }],
    ["empty_text", { text: text("") }],
    ["too_long", { text: text(`Steam'i ${"çok ".repeat(60)}açıver`) }],
    ["extra_calls", { calls: [] }],
    ["extra_calls", { calls: [call(), call()], toolUses: 2 }],
    ["extra_calls", { calls: [call({ service: "memory", tool: "memory_search", level: "read" }), call()], toolUses: 2 }],
    // A refused call never reached the gate, but it was made.
    ["extra_calls", { toolUses: 2 }],
    ["denied", { calls: [call({ allowed: false })] }],
    // The fullscreen question, also when the user said yes.
    ["not_write", { calls: [call({ level: "confirm" })] }],
    ["tool_error", { calls: [call({ isError: true })] }],
    ["tool_error", { calls: [call({ isError: undefined })] }],
    ["no_row", { ran: [] }],
    ["no_row", { ran: [{ tool: "pc_open_site", rowId: "p-mail" }] }],
  ];
  for (const [reason, over] of cases) assert.equal(check(over), reason, reason);
  for (const tool of ["pc_close_app", "pc_lock", "pc_shutdown", "pc_youtube", "pc_watch", "pc_web_search", "pc_media", "pc_volume", "pc_focus_app", "pc_game_mode_on"]) {
    assert.equal(check({ calls: [call({ tool })], ran: [{ tool, rowId: "p-x" }] }), "tool_not_learnable", tool);
  }
  assert.equal(check({ calls: [call({ service: "home-assistant" })] }), "tool_not_learnable");
  assert.equal(check({}, parseRouterConfig("version: 1\nlearning: { pc_tools: [pc_open_site] }")), "tool_not_learnable");
});

test("the spoken name becomes <hedef>, with or without a suffix, folded or not", () => {
  assert.equal(extract("Steam'i açıver"), "<hedef> açıver");
  assert.equal(extract("steami açıver"), "<hedef> açıver");
  assert.equal(extract("bana STEAM uygulamasını açıver lütfen"), "bana <hedef> açıver");
  assert.equal(extract("Kitaplığı açıver", "p-library"), "<hedef> açıver");
  assert.equal(extract("bilgisayarda Steam'i başlatıver"), "bilgisayarda <hedef> başlatıver");
  assert.equal(extract("Google Chrome'u açıver", "p-chrome"), "<hedef> açıver");
  assert.equal(extract("Dota 2'yi açıver", "p-dota", "pc_play_game"), "<hedef> açıver");
  assert.equal(extract("Dota oynayalım", "p-dota", "pc_play_game"), "<hedef> oynayalım");
  assert.equal(extract("postama bakayım", "p-mail", "pc_open_site"), "!target_not_in_text");
  assert.equal(extract("postayı açıver", "p-mail", "pc_open_site"), "<hedef> açıver");
});

test("what the model opened must be what was said", () => {
  assert.equal(extract("Steam'i açıver", "p-chrome"), "!target_not_in_text");
  assert.equal(extract("onu açıver"), "!target_not_in_text");
  assert.equal(extract("Dota'yı açıver", "p-dota", "pc_open_app"), "!target_not_in_text", "another tool");
  assert.equal(extract("Steam'i açıver", "p-gone"), "!no_row");
  // The same name on two rows is claimed by neither.
  assert.equal(extract("Steam'i açıver", "p-steam", "pc_open_app", [...ROWS, { rowId: "p-2", action: "open_app", kind: "app", id: "s2", label: "Steam", aliases: [] }]), "!target_not_in_text");
});

const NEGATED = [
  "açmamalısın", "açmam", "açmamanı istiyorum", "açmamak", "açmasana", "açmayıver", "açmasın", "açma sakın", "açmadan", "açma",
  "açmazsan", "açmadın", "açmıyorsun", "açamazsın", "açtırma", "aç ma", "açmamak lazım", "istemiyorum", "boşver",
];

test("words that must not become a rule", () => {
  assert.equal(extract("Steam"), "!bare_name");
  assert.equal(extract("Steam'den Steam'i açıver"), "!target_ambiguous");
  assert.equal(extract("Steam'i Chrome yanında açıver"), "!name_word_in_pattern");
  assert.equal(extract("Steam'i 5 dakikaya açıver"), "!stray_number");
  assert.equal(extract("Steam'i beş dakikaya açıver"), "!stray_number");
  for (const s of ["Steam'i açma", "Steam'i açmayın", "Steam'i açmasana", "Steam'i açmaz mısın", "Steam'i sakın elleme", "Steam'i açmanı istemiyorum", "Steam değil"]) {
    assert.equal(extract(s), "!negation", s);
  }
  for (const w of NEGATED) assert.equal(extract(`Steam'i ${w}`), "!negation", w);
  for (const w of ["açmak istiyorum", "hemen açıver", "tamam açıver"]) assert.doesNotMatch(extract(`Steam'i ${w}`), /^!/, w);
  assert.equal(extract("Steam'i açıver ve indirmeleri göster"), "!stop_word");
  assert.equal(extract("Steam açık mı"), "!stop_word");
  // T35.3: music and YouTube turns, whatever tool the model took.
  for (const s of ["Spotify'dan müzik çal", "Spotify'ı çalar mısın", "Spotify'da bir şarkı açıver"]) assert.equal(extract(s, "p-spot"), "!music_word", s);
  assert.equal(extract("YouTube'u açıver", "p-yt", "pc_open_site"), "!music_target");
  assert.equal(extract("Spotify'ı çalıştırıver", "p-spot"), "<hedef> çalıştırıver");
});

test("no name, row id or argument leaves the extractor", () => {
  const r = extractPcPattern(text("bana Steam'i açıver"), { tool: "pc_open_app", rowId: "p-steam" }, ROWS, claim, cfg);
  assert.ok(r.ok);
  assert.deepEqual(r.value, {
    tokens: ["bana", "<hedef>", "açıver"],
    service: "shadow-pc",
    tool: "pc_open_app",
    domains: [],
    keywords: [],
    binding: { target: "hedef" },
    signature: "shadow-pc|pc_open_app|target=hedef",
  });
});

test("the gateway reports every call of a turn, also one refused before the gate", async () => {
  const seen: string[] = [];
  const ran: PcRan[] = [];
  const tool = (name: string, over: Partial<LocalTool> = {}): LocalTool => ({ name, description: "", shape: { app: z.string() }, handler: async () => ({ text: "ok", isError: false }), ...over });
  const gateway = new McpGateway({
    sources: [{ kind: "local", service: "shadow-pc", tools: [tool("open"), tool("refused", { prepare: async () => ({ text: "no", isError: true }) })] }],
  });
  let gated = 0;
  const gate = Object.assign(
    async () => {
      gated++;
      return { behavior: "allow" as const };
    },
    { origin: { toolCall: (id: string) => void seen.push(id), pcRan: (c: PcRan) => void ran.push(c) } },
  );
  const run = (name: string, args: Record<string, unknown>, id: string) => gateway.call("shadow-pc", name, args, gate as never, { signal: new AbortController().signal, toolUseID: id });
  await run("refused", { app: "x" }, "t1");
  await run("open", {}, "t2"); // invalid arguments
  await run("nope", {}, "t3");
  await run("open", { app: "x" }, "t4");
  assert.deepEqual(seen, ["t1", "t2", "t3", "t4"]);
  assert.equal(gated, 1);
  gateway.close();
});
