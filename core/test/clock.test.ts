/**
 * T89: time and date questions without a model. The answer texts and the spoken
 * form (clock.ts), the `clock-*` rules of the repo router.yaml, and one turn
 * through a real Session with a counting model.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, test } from "node:test";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { clockAnswer, speakClockTimes } from "../src/clock.js";
import { ConversationLog } from "../src/conversation-log.js";
import { PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { checkRouterServices, loadRouterFile, parseRouterConfig, RouterConfigError } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { Session } from "../src/session.js";

const cfg = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const router = new TieredRouter({ config: cfg, models: { 1: "m1", 2: "m2", 3: "m3" } });
const route = (text: string) => router.route({ text, source: "voice", device: "phone" });

// 14:46 on Wednesday 2026-12-23 in Istanbul (UTC+3).
const NOW = new Date("2026-12-23T11:46:40Z");

describe("clockAnswer", () => {
  test("time, weekday and date, not rounded", () => {
    assert.equal(clockAnswer("time", NOW), "Saat 14:46.");
    assert.equal(clockAnswer("weekday", NOW), "Bugün günlerden çarşamba.");
    assert.equal(clockAnswer("date", NOW), "Bugün 23 Aralık 2026 Çarşamba.");
  });

  test("the zone is Istanbul whatever the host's: the day turns at 21:00 UTC", () => {
    const originalTz = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/New_York", "Asia/Tokyo"]) {
        process.env.TZ = tz;
        const late = new Date("2026-12-31T21:05:00Z");
        assert.equal(clockAnswer("time", late), "Saat 00:05.", tz);
        assert.equal(clockAnswer("weekday", late), "Bugün günlerden cuma.", tz);
        assert.equal(clockAnswer("date", late), "Bugün 1 Ocak 2027 Cuma.", tz);
        assert.equal(clockAnswer("time", new Date("2026-12-31T20:59:59Z")), "Saat 23:59.", tz);
      }
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });
});

describe("speakClockTimes", () => {
  const cases: [text: string, spoken: string][] = [
    ["Saat 14:46.", "Saat on dört kırk altı."],
    ["Saat 00:05.", "Saat gece on iki sıfır beş."],
    ["Saat 00:00.", "Saat gece on iki."],
    ["Saat 09:00.", "Saat dokuz."],
    ["Saat 13:05.", "Saat on üç sıfır beş."],
    ["Saat 10:10.", "Saat on on."],
    ["Saat 20:30.", "Saat yirmi otuz."],
    ["Saat 23:59.", "Saat yirmi üç elli dokuz."],
    ["Gece 00:30 gibi.", "Gece on iki otuz gibi."],
    ["Gece 01:30 gibi.", "Gece bir otuz gibi."],
    ["15:30'da ve 09:00’da", "on beş otuzda ve dokuzda"],
    ["14:24'e kadar", "on dört yirmi dörde kadar"],
    ["09:00 ile 17:30 arası", "dokuz ile on yedi otuz arası"],
  ];
  for (const [text, spoken] of cases) test(`${text} → ${spoken}`, () => assert.equal(speakClockTimes(text), spoken));

  test("anything that is not a lone clock time is unchanged", () => {
    for (const text of ["14:46:10", "24:00", "12:60", "3:2", "112:30", "14:305", "UTC+03:00", "09:00-17:30", "00:00'da", "Bugün 23 Aralık 2026 Çarşamba.", "21.5 derece", ""]) {
      assert.equal(speakClockTimes(text), text);
    }
  });
});

describe("clock rules", () => {
  const matching: Record<string, string[]> = {
    "clock-time": [
      "saat kaç", "Saat kaç?", "SAAT KAÇ", "saat kac", "Saat kaç...", "şu an saat kaç", "Şu an, saat kaç?", "şuan saat kaç", "şu anda saat kaç",
      "saat şu an kaç", "saat kaç şu an", "Saat kaç oldu?", "şimdi saat kaç", "acaba saat kaç", "bana saati söyler misin", "Saati söyle.",
    ],
    "clock-weekday": ["bugün günlerden ne", "Bugün günlerden ne?", "bugun gunlerden ne", "günlerden ne", "günlerden ne bugün", "bugün hangi gün", "hangi gündeyiz"],
    "clock-date": ["bugün ayın kaçı", "Bugün ayın kaçı?", "ayın kaçı", "ayın kaçı bugün", "bugün tarih ne", "Bugün tarih kaç?", "tarih ne", "bugünün tarihi ne", "bugünün tarihi", "hangi tarihteyiz"],
  };
  for (const [rule, texts] of Object.entries(matching)) {
    test(rule, () => {
      for (const text of texts) {
        const d = route(text);
        assert.equal(d.rule, rule, text);
        assert.equal(d.tier, 0, text);
        assert.equal(d.direct?.clock, rule.slice("clock-".length), text);
      }
    });
  }

  test("other time and date questions go to the model", () => {
    const texts = [
      "saat kaçta", "saat kaçta kalkayım", "maç saat kaçta", "toplantı saat kaçta başlıyor", "saat kaça kadar açık",
      "Londra'da saat kaç", "New York'ta şu an saat kaç", "saat kaç Tokyo'da", "saat kaç oldu maç başladı mı", "Saat kaç oldu? Maç başladı mı?",
      "saat kaç hava nasıl", "saat kaçtı", "saat kaç olacak", "akıllı saat kaç para", "saati kur", "saati yediye kur",
      "yarın günlerden ne", "dün günlerden neydi", "29 Ekim günlerden ne", "bugün hangi gün maç var", "yarın ayın kaçı", "cuma ayın kaçı",
      "bayram ayın kaçında", "maçın tarihi ne", "tarih nedir", "yarın tarih ne", "bugün tarihte ne oldu",
    ];
    for (const text of texts) assert.notEqual(route(text).tier, 0, text);
  });

  test("always available: no startup warning without any service", () => {
    assert.deepEqual(checkRouterServices(cfg, []).filter((w) => w.includes("clock")), []);
  });

  test("validation: only service, tool and ask; ask nowhere else", () => {
    const problems = (body: string) => {
      try {
        parseRouterConfig(`version: 1\nrules:\n  - id: r\n    tier: 0\n${body}`);
        return "";
      } catch (err) {
        assert.ok(err instanceof RouterConfigError);
        return err.problems.join("\n");
      }
    };
    const bare = '    patterns: ["saat kaç"]\n    service: shadow-clock\n    tool: clock\n';
    assert.equal(problems(`${bare}    ask: time\n`), "");
    assert.match(problems(bare), /ask: required/);
    assert.match(problems(`${bare}    ask: year\n`), /ask/);
    assert.match(problems(`${bare}    ask: time\n    reply: "x"\n`), /not allowed on clock rules/);
    assert.match(problems('    patterns: ["<ad> saat kaç"]\n    service: shadow-clock\n    tool: clock\n    ask: time\n'), /clock patterns take no <ad>/);
    assert.match(problems('    patterns: ["saat kaç"]\n    service: home-assistant\n    tool: clock\n    ask: time\n'), /needs service shadow-clock/);
    assert.match(problems('    patterns: ["saat kaç"]\n    service: shadow-clock\n    tool: weather\n    ask: time\n'), /takes only clock/);
    assert.match(problems('    patterns: ["hava"]\n    service: shadow-weather\n    tool: weather\n    ask: time\n'), /only allowed on clock rules/);
  });
});

describe("a clock turn through the session", () => {
  const dir = mkdtempSync(join(tmpdir(), "shadow-clock-test-"));
  const open: Session[] = [];
  after(async () => {
    await Promise.all(open.map((s) => s.close("test_end")));
    rmSync(dir, { recursive: true, force: true });
  });

  function harness() {
    let modelCalls = 0;
    const agent: AgentRunner = {
      async runTurn(_req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
        modelCalls++;
        cb.onDelta("model");
        return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
      },
    };
    const synthesized: string[] = [];
    const frames: ServerFrame[] = [];
    // No Home Assistant client, no service at all.
    const session = new Session(
      {
        agent,
        policy: new PermissionPolicy([]),
        router,
        stt: { transcribe: async () => ({ text: "Saat kaç?" }) },
        tts: {
          synthesize: async (text) => {
            synthesized.push(text);
            return { mime: "audio/wav", data: Buffer.from("RIFF") };
          },
          voices: async () => ({ default: "v", voices: ["v"] }),
        },
        log: new ConversationLog(dir),
        logger: { info: () => {}, warn: () => {} },
        confirmTimeoutMs: 200,
        clock: () => NOW,
      },
      { sessionId: `s${open.length}`, device: "phone" },
      (f) => void frames.push(f),
    );
    open.push(session);
    const answer = (id: string) => frames.find((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id)?.text;
    return { session, frames, synthesized, answer, modelCalls: () => modelCalls };
  }

  test("digits on screen, words in the streamed speech, no model and no tool", async () => {
    const h = harness();
    await h.session.handle({ type: "speech_prefs", enabled: true, mode: "text" });
    await h.session.handle({ type: "user_text", id: "t1", text: "Saat kaç?" });
    assert.equal(h.answer("t1"), "Saat 14:46.");
    await new Promise((r) => setTimeout(r, 20));
    const spoken = h.frames.flatMap((f) => (f.type === "speech_chunk" && "text" in f ? [f.text] : []));
    assert.deepEqual(spoken, ["Saat on dört kırk altı."]);
    assert.equal(h.modelCalls(), 0);
    assert.equal(h.frames.some((f) => f.type === "tool"), false);
  });

  test("`speak` of the shown text (a client without streaming) says the words too", async () => {
    const h = harness();
    await h.session.handle({ type: "speak", id: "t2", text: "Saat 09:00." });
    assert.deepEqual(h.synthesized, ["Saat dokuz."]);
  });

  test("a question about another city reaches the model", async () => {
    const h = harness();
    await h.session.handle({ type: "user_text", id: "t3", text: "Londra'da saat kaç" });
    assert.equal(h.answer("t3"), "model");
    assert.equal(h.modelCalls(), 1);
  });
});
