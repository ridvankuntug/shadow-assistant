/**
 * T94: robot vacuum commands end to end: a real Session, the shipped router.yaml and
 * services.yaml, the gateway and the `shadow-vacuum` service. Home Assistant is a fake MCP client
 * plus an injected fetch, the model a fake that makes scripted calls. Nothing real is reached;
 * names, ids, URL and token are made up ("Pertev" is only an example of an alias).
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AgentRunner, TurnCallbacks, TurnRequest, TurnResult } from "../src/agent.js";
import { parse as parseYaml } from "yaml";
import { ConversationLog } from "../src/conversation-log.js";
import type { DirectToolResult, RemoteMcpClient } from "../src/mcp-direct.js";
import { McpGateway, type GatewayToolResult } from "../src/mcp-gateway.js";
import { GATE_SUMMARY_SUFFIX, PermissionPolicy } from "../src/permissions.js";
import type { ServerFrame } from "../src/protocol.js";
import { loadRouterFile, NEVER_LEARNABLE_DOMAINS } from "../src/router-config.js";
import { TieredRouter } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { Session } from "../src/session.js";
import { VACUUM_OPS, VACUUM_SERVICE, vacuumGate } from "../src/vacuum.js";
import { entityIdOf, VACUUM_SENT_NOTE, VACUUM_TEXT, vacuumService } from "../src/vacuum-tool.js";
import type { WeatherFetch } from "../src/weather.js";

const ROUTER = loadRouterFile(fileURLToPath(new URL("../../router.yaml", import.meta.url)));
const BASE = "http://ha.test:8123";
const ENV = { HA_URL: BASE, HA_CORE_TOKEN: "test-token" };
const SERVICES = parseServices(readFileSync(fileURLToPath(new URL("../../services.yaml", import.meta.url)), "utf8"), ENV).services;
const HA = "home-assistant";
const LIVE = "homeassistant__GetLiveContext";
const CALL_ACTION = "homeassistant__call_action";

interface Device {
  names: string;
  domain: string;
  state?: string;
  area?: string;
  id: string;
  friendly?: string;
}
const PERTEV: Device = { names: "Robot X1, Pertev, robot süpürge", domain: "vacuum", state: "docked", id: "vacuum.test_one", friendly: "Robot X1", area: "Koridor" };
const PLAIN: Device = { names: "Model X1", domain: "vacuum", state: "docked", id: "vacuum.test_one", friendly: "Model X1" };
const SECOND: Device = { names: "Fikret", domain: "vacuum", state: "docked", id: "vacuum.test_two", friendly: "Fikret" };
const LAMP: Device = { names: "Çalışma Lambası", domain: "light", state: "on", id: "light.test", friendly: "Çalışma Lambası", area: "Yatak Odası" };
const PLUG: Device = { names: "Süpürge", domain: "switch", state: "off", id: "switch.test", friendly: "Süpürge" };
const SOCKET: Device = { names: "Süpürge Prizi", domain: "switch", state: "off", id: "switch.test2", friendly: "Süpürge Prizi" };

const root = mkdtempSync(join(tmpdir(), "shadow-session-vacuum-test-"));
const open: Session[] = [];
after(async () => {
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(root, { recursive: true, force: true });
});

interface Use {
  service?: string;
  tool: string;
  args: Record<string, unknown>;
}

interface Options {
  devices?: Device[];
  /** HTTP status of the command; "throw" = no answer. */
  post?: number | "throw";
  states?: number | "throw";
  live?: "down";
  readOnly?: boolean;
}

let counter = 0;
async function harness(o: Options = {}) {
  const dir = join(root, `d${++counter}`);
  mkdirSync(dir, { recursive: true });
  const devices = o.devices ?? [PERTEV, LAMP];
  const posts: Array<{ path: string; body: unknown }> = [];
  const remote: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const logs: string[] = [];
  const log = (_l: string, m: string) => void logs.push(m);
  const fetchFn: WeatherFetch = async (url, init) => {
    const path = url.slice(BASE.length);
    assert.equal(init.redirect, "error");
    const post = init.method === "POST";
    if (post) posts.push({ path, body: JSON.parse(init.body ?? "null") });
    else assert.equal(path, "/api/states");
    const status = (post ? o.post : o.states) ?? 200;
    if (status === "throw") throw new Error(`connect ${BASE}`);
    return { status, ok: status < 300, json: async () => (status >= 300 ? { message: "HA secret error text" } : devices.map((d) => ({ entity_id: d.id, state: d.state, attributes: { friendly_name: d.friendly } }))) };
  };
  const client: RemoteMcpClient = {
    async callTool(_s, tool, args): Promise<DirectToolResult> {
      if (tool !== LIVE) {
        remote.push({ tool, args });
        return { text: "ok", isError: false };
      }
      if (o.live === "down") throw new Error("down");
      const lines = devices.flatMap((d) => [`- names: ${d.names}`, `  domain: ${d.domain}`, `  state: '${d.state ?? "on"}'`, ...(d.area ? [`  areas: ${d.area}`] : [])]);
      return { text: JSON.stringify({ result: ["Live Context:", ...lines].join("\n") }), isError: false };
    },
    listTools: async () => ({ tools: [LIVE, CALL_ACTION].map((name) => ({ name, inputSchema: { type: "object" } })) }),
  };
  const svc = vacuumService({ env: ENV, live: (signal) => client.callTool(HA, LIVE, {}, signal), log, fetch: fetchFn });
  assert.ok(svc);
  await svc.names.refresh();
  const gateway = new McpGateway({ sources: [svc.source, { kind: "remote", service: HA, client }] });
  const queue: Use[][] = [];
  const results: GatewayToolResult[] = [];
  let modelTurns = 0;
  const agent: AgentRunner = {
    async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
      modelTurns++;
      for (const u of queue.shift() ?? []) results.push(await gateway.call(u.service ?? VACUUM_SERVICE, u.tool, u.args, req.canUseTool, { signal: req.signal ?? new AbortController().signal }));
      cb.onDelta("model");
      return { text: "model", inputTokens: 1, outputTokens: 1, durationMs: 1, sessionId: "sdk", tools: [] };
    },
  };
  const frames: ServerFrame[] = [];
  let answer = false;
  const session: Session = new Session(
    {
      agent,
      policy: new PermissionPolicy([...SERVICES, svc.def], { readOnly: o.readOnly === true }),
      router: new TieredRouter({ config: ROUTER, models: { 1: "m1", 2: "m2", 3: "m3" }, vacuum: svc.names }),
      stt: { transcribe: async () => ({ text: "" }) },
      tts: { synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }), voices: async () => ({ default: "v", voices: ["v"] }) },
      log: new ConversationLog(dir),
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: 2_000,
      direct: client,
      gateWords: { domainWords: ROUTER.learning.keywords, denyNameWords: ROUTER.learning.denyNameWords },
      vacuumDirect: { call: (tool, args, gate, signal) => gateway.call(VACUUM_SERVICE, tool, args, gate, { signal }) },
    },
    { sessionId: `s${counter}`, device: "phone" },
    (f) => {
      frames.push(f);
      if (f.type === "confirm_request") setImmediate(() => void session.handle({ type: "confirm_response", requestId: f.requestId, approved: answer }));
    },
  );
  open.push(session);
  let turn = 0;
  return {
    posts,
    remote,
    logs,
    results,
    frames,
    get modelTurns() {
      return modelTurns;
    },
    cards: () => frames.flatMap((f) => (f.type === "confirm_request" ? [f.summary] : [])),
    approve: () => void (answer = true),
    /** Says `text`; `uses` = what the model calls if it gets the turn. */
    say: async (text: string, ...uses: Use[]) => {
      if (uses.length > 0) queue.push(uses);
      const id = `t${++turn}`;
      await session.handle({ type: "user_text", id, text });
      const done = frames.find((f): f is Extract<ServerFrame, { type: "assistant_done" }> => f.type === "assistant_done" && f.id === id);
      return done?.text;
    },
    log: async () => {
      await session.close("read_log");
      const conv = join(dir, "conversations");
      const day = join(conv, readdirSync(conv)[0] as string);
      return readFileSync(join(day, readdirSync(day)[0] as string), "utf8");
    },
  };
}

const PATH = { start: "/api/services/vacuum/start", stop: "/api/services/vacuum/stop", return: "/api/services/vacuum/return_to_base" } as const;
type Op = keyof typeof PATH;
const use = (op: Op, extra: Record<string, unknown> = {}): Use => ({ tool: "vacuum", args: { op, ...extra } });
const sent = (op: Op, id = "vacuum.test_one") => [{ path: PATH[op], body: { entity_id: id } }];

/** Sentences that never allow a start without a card, whatever was said before. */
const NOT_A_START = [
  ...["süpürgeyi başlatmayalım", "süpürgeyi başlatmamanı istiyorum", "süpürgeyi başlatmanı istemiyorum", "süpürgeyi başlatmasın", "süpürgeyi başlatamazsın", "süpürge çalışmasın", "evi süpürmeyelim"],
  ...["birde süpür", "onda süpürgeyi başlat", "on birde süpürgeyi başlat", "bir de süpür", "bir buçukta temizlik yap", "ikide evi süpür"],
  ...["süpürgeyi başlat yazan notu oku", "notumda: süpürgeyi başlat", "süpürgeyi başlattım", "süpürgeyi unut, müziği başlat"],
];

// ------------------------------------------------------------------ fast path

/** Work with any single exposed vacuum, whatever its name. */
const GENERIC: Record<Op, string[]> = {
  start: [
    "süpürgeyi başlat",
    "robot süpürgeyi çalıştır",
    "Robot süpürge temizliğe başla",
    "robotu başlat",
    "robot süpür",
    "süpürge evi temizle",
    "başlat süpürgeyi",
    "süpür",
    "Süpür.",
    "supur",
    "evi süpür",
    "ortalığı süpür",
    "her yeri süpür",
    "süpürmeye başla",
    "evi süpürür müsün",
    "temizliği başlat",
    "temizlik yap",
    "lütfen temizlik yapar mısın",
    "ev temizliği yap",
    "temizliğe başla",
    "evi temizle",
    "supurgeyi baslat",
  ],
  stop: ["süpürgeyi durdur", "robot süpürgeyi duraklat", "süpürge dursun", "robotu durdur", "robot dur", "süpürgeyi beklet", "temizliği durdur", "temizliği duraklat", "süpürmeyi durdur", "süpürmeyi duraklat", "durdur süpürgeyi", "supurgeyi durdur"],
  return: [
    "süpürgeyi bitir",
    "temizliği bitir",
    "süpürmeyi bitir",
    "süpürge istasyona dön",
    "robot süpürge istasyonuna dönsün",
    "robot şarja dön",
    "süpürgeyi yerine gönder",
    "temizliği bitir ve istasyona dön",
    "supurge istasyona don",
  ],
};
/** Need the alias from Home Assistant. */
const NAMED: Record<Op, string[]> = {
  start: ["Pertev'i başlat", "Pertevi çalıştır", "pertev süpür", "Pertev evi süpür", "Pertev temizlik yap", "Pertev başla", "başlat Pertev'i"],
  stop: ["Pertev'i durdur", "Pertevi duraklat", "Pertev dur", "PERTEV'İ DURDUR"],
  return: ["Pertev'i bitir", "Pertev istasyona dön", "Pertev şarja dön", "Pertev yerine dön", "pertev istasyona don"],
};

describe("fast path", () => {
  for (const op of ["start", "stop", "return"] as const) {
    test(`${op}: clear commands run at tier 0 with one fixed HA call, no card, no model`, async () => {
      for (const [device, phrases] of [[PLAIN, GENERIC[op]], [PERTEV, [...GENERIC[op], ...NAMED[op]]]] as const) {
        for (const text of phrases) {
          const h = await harness({ devices: [device, LAMP] });
          const answer = await h.say(text);
          assert.deepEqual(h.posts, sent(op), text);
          assert.equal(h.modelTurns, 0, text);
          assert.deepEqual(h.cards(), [], text);
          assert.equal(answer, VACUUM_TEXT.sent(device.friendly as string, op), text);
          assert.deepEqual(h.remote, [], text);
        }
      }
    });
  }

  test("everything else is not claimed: nothing is sent, the model or the rule of today gets it", async () => {
    const h = await harness();
    for (const text of [
      ...["durdur", "bitir", "başlat", "dur", "temizle", "devam et", "müziği durdur", "istasyona dön", "yerine dön"],
      ...["Pertev", "süpürge", "robot süpürge", "temizlik"],
      ...["süpürge çalışıyor mu?", "süpürgeyi başlattın mı", "temizlik bitti mi", "Pertev nerede"],
      ...["süpürgeyi başlatma", "Pertev'i durdurma", "temizlik yapma", "süpürme", "evi süpürme"],
      ...["yarın temizlik yap", "her gün temizlik yap", "süpürgeyi saat beşte başlat", "akşam evi süpür", "ben çıkınca süpür"],
      ...["salonu temizle", "salonu süpür", "Pertev mutfağı süpür", "süpürge yatak odasını temizle"],
      ...["sohbeti temizle", "listeyi temizle", "önbelleği temizle", "Perşembe'yi başlat", "Perşembe süpür", "Fikret'i başlat"],
      ...["süpürgeyi başlat ve ışığı kapat", "Süpürgeyi durdur. Işığı kapat."],
    ]) {
      await h.say(text);
      assert.deepEqual(h.posts, [], text);
    }
    assert.deepEqual(h.cards(), []);
  });

  test("bare media and PC words keep their rule", () => {
    const vacuum = { name: () => undefined, genericTaken: () => false };
    const router = new TieredRouter({ config: ROUTER, models: { 1: "a", 2: "b", 3: "c" }, vacuum });
    const rule = (text: string) => router.route({ text, source: "text", device: "d" }).rule;
    assert.equal(rule("duraklat"), "pc-media-pause");
    assert.equal(rule("müziği durdur"), "pc-media-pause");
    for (const t of ["durdur", "bitir", "başlat", "devam et", "temizle"]) assert.equal(rule(t), "default", t);
    assert.equal(rule("fanı durdur"), "device-off");
  });

  test("a command asked as a question shows a card first", async () => {
    const h = await harness();
    await h.say("süpürgeyi başlat?");
    assert.deepEqual(h.posts, []);
    assert.ok(h.cards()[0]?.endsWith(GATE_SUMMARY_SUFFIX.question_turn), h.cards()[0]);
  });

  test("no vacuum exposed: a clear answer; offline: said so; neither is sent", async () => {
    const none = await harness({ devices: [LAMP] });
    assert.equal(await none.say("süpürgeyi başlat"), VACUUM_TEXT.none);
    assert.equal(none.modelTurns, 0);
    const off = await harness({ devices: [{ ...PERTEV, state: "unavailable" }] });
    assert.equal(await off.say("temizlik yap"), VACUUM_TEXT.offline);
    assert.deepEqual([...none.posts, ...off.posts], []);
  });

  test("several vacuums: a name picks one, a generic word goes to the model, which gets no guess either", async () => {
    const h = await harness({ devices: [PLAIN, SECOND] });
    assert.equal(await h.say("süpürgeyi başlat", use("start"), use("start", { name: "Fikret" })), "model");
    assert.match(h.results[0]?.content[0]?.text ?? "", /Model X1, Fikret/);
    assert.equal(h.cards().length, 1, "a name the user did not say asks");
    assert.deepEqual(h.posts, []);
    await h.say("Fikret'i durdur");
    assert.deepEqual(h.posts, sent("stop", "vacuum.test_two"));
  });

  test("a plug called 'Süpürge': the generic words are not the vacuum's any more, its own name is", async () => {
    const h = await harness({ devices: [PERTEV, PLUG] });
    await h.say("süpürgeyi çalıştır");
    assert.deepEqual(h.posts, []);
    await h.say("Pertev'i çalıştır");
    assert.deepEqual(h.posts, sent("start"));
  });

  test("a refusal, no answer and an unreachable HA are told honestly; one attempt; nothing of HA leaks", async () => {
    for (const [o, text, tries] of [
      [{ post: 500 }, VACUUM_TEXT.refused, 1],
      [{ post: 400 }, VACUUM_TEXT.refused, 1],
      [{ post: 504 }, VACUUM_TEXT.unknown, 1],
      [{ post: "throw" }, VACUUM_TEXT.unknown, 1],
      [{ post: 401 }, VACUUM_TEXT.auth, 1],
      [{ states: "throw" }, VACUUM_TEXT.unreachable, 0],
      [{ live: "down" }, VACUUM_TEXT.unreachable, 0],
    ] as const) {
      const h = await harness(o);
      assert.equal(await h.say("süpürgeyi durdur"), text);
      assert.equal(h.posts.length, tries);
      assert.equal(h.modelTurns, 0);
      assert.doesNotMatch(JSON.stringify([h.frames, h.logs]), /secret|ha\.test|test-token|vacuum\.test/);
    }
  });

  test("read-only mode sends nothing", async () => {
    const h = await harness({ readOnly: true });
    assert.equal(await h.say("süpürgeyi başlat"), ROUTER.direct.messages.read_only);
    assert.deepEqual(h.posts, []);
  });

  test("an entity that cannot be matched to exactly one id is not commanded", async () => {
    const twin: Device = { ...PERTEV, names: "Robot X1", id: "vacuum.test_hidden", domain: "sensor" };
    const h = await harness({ devices: [PERTEV, twin] });
    assert.equal(await h.say("Pertev'i başlat"), VACUUM_TEXT.hidden);
    assert.deepEqual(h.posts, []);
  });

  test("a name with a comma never reaches a hidden vacuum called like its first part", async () => {
    const exposed: Device = { names: "Robot, X1", domain: "vacuum", id: "vacuum.test_one", friendly: "Robot, X1" };
    const hidden: Device = { names: "Gizli", domain: "sensor", id: "vacuum.test_hidden", friendly: "Robot" };
    const h = await harness({ devices: [exposed, hidden] });
    assert.equal(await h.say("robotu başlat"), VACUUM_TEXT.hidden);
    assert.deepEqual(h.posts, []);
    const alone = await harness({ devices: [exposed] });
    await alone.say("robotu başlat");
    assert.deepEqual(alone.posts, sent("start"));
  });

  test("entityIdOf: several exposed vacuums need one state each", () => {
    const e = (...names: string[]) => ({ names, domain: "vacuum", state: "docked", areas: [], attributes: {} });
    const a = e("Robot", "X1");
    const b = e("Fikret");
    const states = [{ id: "vacuum.a", name: "robot x1" }, { id: "vacuum.b", name: "fikret" }];
    assert.deepEqual(entityIdOf(a, [a, b], states), { id: "vacuum.a" });
    const c = e("Robot");
    assert.equal(entityIdOf(a, [a, c], [states[0]!, { id: "vacuum.c", name: "robot" }]), "unresolved");
    assert.equal(entityIdOf(a, [a, b], [states[0]!]), "unresolved");
    assert.equal(entityIdOf(a, [a], states), "hidden");
  });

  test("the reviewer's sentences are not claimed", async () => {
    for (const devices of [[PERTEV, LAMP], [{ ...PLAIN, names: "Süpürge", friendly: "Süpürge" }, SOCKET]]) {
      const h = await harness({ devices });
      for (const text of [...NOT_A_START, "süpürge prizini kapatıver", "süpürge prizini durdur", "notlarımı oku", "süpürgeyi birde durdur"]) await h.say(text);
      assert.deepEqual(h.posts, []);
      assert.deepEqual(h.cards(), []);
    }
  });

  test("every phrase of the vacuum rules is a wish the gate knows, and only for its own kind of command", () => {
    const doc = parseYaml(readFileSync(fileURLToPath(new URL("../../router.yaml", import.meta.url)), "utf8")) as {
      groups: Record<string, string[]>;
      rules: Array<{ service?: string; op?: string; patterns: string[] }>;
    };
    const expand = (pattern: string): string[] =>
      (pattern.match(/\{[^}]*\}|\S+/g) ?? []).reduce<string[]>(
        (acc, tok) => {
          const alts = tok === "<hedef>" ? ["pertev"] : !tok.startsWith("{") ? [tok] : tok.slice(1, -1).split("|").flatMap((a) => (a.startsWith("@") ? (doc.groups[a.slice(1)] as string[]) : [a]));
          return acc.flatMap((x) => alts.map((a) => `${x} ${a}`.trim()));
        },
        [""],
      );
    const home = [{ names: ["Robot X1", "Pertev"], domain: "vacuum", state: "docked", areas: [], attributes: {} }];
    let n = 0;
    for (const r of doc.rules.filter((x) => x.service === VACUUM_SERVICE)) {
      for (const text of r.patterns.flatMap(expand)) {
        n++;
        for (const op of VACUUM_OPS) {
          const same = (op === "start") === (r.op === "start");
          assert.equal(vacuumGate({ op }, [text], home), same ? undefined : "not_as_said", `${text} / ${op}`);
        }
      }
    }
    assert.ok(n > 500, String(n));
  });
});

// ------------------------------------------------------------------ model path

describe("model turn", () => {
  test("phrasings no rule knows run without a card, 'duraklat' as stop", async () => {
    for (const [text, op] of [
      ["Pertev biraz ara versin", "stop"],
      ["süpürge çok ses yapıyor, duraklatıver", "stop"],
      ["şu bizim robotu bir çalıştırıver", "start"],
      ["hadi artık evi bir güzel süpür", "start"],
      ["temizle", "start"],
      ["istasyona dön", "return"],
      ["süpürge işini bitirsin de yerine geçsin", "return"],
    ] as const) {
      const h = await harness();
      await h.say(text, use(op));
      assert.deepEqual(h.cards(), [], text);
      assert.deepEqual(h.posts, sent(op), text);
      assert.equal(h.results[0]?.content[0]?.text, VACUUM_SENT_NOTE);
    }
  });

  test("a follow-up without the name still counts (the gate's window)", async () => {
    const h = await harness();
    await h.say("süpürge hakkında konuşalım");
    await h.say("artık çalışsın", use("start"));
    assert.deepEqual(h.cards(), []);
    assert.deepEqual(h.posts, sent("start"));
  });

  test("not the user's vacuum command: a card, and nothing is sent without a yes", async () => {
    const S = GATE_SUMMARY_SUFFIX;
    for (const [text, op, suffix] of [
      ["notlarımı oku", "start", S.unknown_target],
      ["sohbeti temizle", "start", S.unknown_target],
      ["listeyi temizle", "start", S.unknown_target],
      ["önbelleği temizle", "stop", S.unknown_target],
      ["temizlik listesini oku", "start", S.unknown_target],
      ["Perşembe'yi başlat", "start", S.unknown_target],
      ["süpürgelik fiyatlarını araştır", "start", S.unknown_target],
      ["süpürge çalışıyor mu", "start", S.question_turn],
      ["süpürgeyi başlatma", "start", S.not_as_said],
      ["Pertev'i durdurma", "stop", S.not_as_said],
      ["yarın temizlik yap", "start", S.not_as_said],
      ["her gün evi süpür", "start", S.not_as_said],
      ["on dakika sonra süpürgeyi durdur", "stop", S.not_as_said],
      ["ben çıkınca süpür", "start", S.not_as_said],
      ["salonu süpür", "start", S.not_as_said],
      ["Pertev çalışma odasını temizlesin", "start", S.not_as_said],
      ["Pertev koridoru süpürsün", "start", S.not_as_said],
    ] as const) {
      const h = await harness();
      await h.say(text, use(op));
      assert.equal(h.cards().length, 1, text);
      assert.ok(h.cards()[0]?.endsWith(suffix), `${text}: ${h.cards()[0]}`);
      assert.deepEqual(h.posts, [], text);
    }
  });

  test("an earlier vacuum command allows nothing: the current sentence must ask for this very operation", async () => {
    for (const [first, text, op] of [
      ["süpürgeyi durdur", "notlarımı oku", "start"],
      ["süpürgeyi başlat", "notlarımı oku", "start"],
      ["süpürgeyi başlat", "notlarımı oku", "stop"],
      ["süpürgeyi durdur", "müziği başlat", "start"],
      ["süpürgeyi durdur", "tamam", "start"],
      ["süpürgeyi başlat", "müziği durdur", "stop"],
      ["temizlik yap", "ışığı kapat", "stop"],
      ["merhaba", "süpürgeyi durdur ama önce bekle", "start"],
      ["merhaba", "süpürgeyi durduruver", "start"],
      // Every clause must be known for a start: conditions, quotations, withdrawals, other wishes.
      ...[
        "yağmur yağarsa, süpürgeyi başlat",
        "eğer evde kimse yoksa, evi süpür",
        "kapı kapanırsa ve ışıklar sönerse, temizlik yap",
        "ben evden çıkayım, süpürgeyi başlat",
        "annem dedi ki, süpürgeyi başlat",
        "süpürgeyi başlat, diye yazıyor notta",
        "notta şu yazıyor. süpürgeyi başlat",
        "şunu İngilizceye çevir, süpürgeyi başlat",
        "süpürgeyi başlat, hayır",
        "süpürgeyi başlat, şaka yaptım",
        "süpürgeyi başlat, sadece girişi",
        "ışığı kapat ve süpürgeyi çalıştır",
      ].map((t) => ["merhaba", t, "start"] as const),
      ["merhaba", "temizliği bitiriver", "start"],
      ["merhaba", "şu süpürgeyi bir başlatıver", "stop"],
      ["merhaba", "şu süpürgeyi bir başlatıver", "return"],
      ["merhaba", "süpürgeyi durdurmayalım", "stop"],
      ["merhaba", "süpürgeyi durdurmamanı istiyorum", "return"],
      ["merhaba", "süpürgeyi birde durdur", "stop"],
      ...NOT_A_START.map((t) => ["süpürge hakkında konuşalım", t, "start"] as const),
    ] as const) {
      const h = await harness();
      await h.say(first);
      const before = h.posts.length;
      await h.say(text, use(op));
      assert.equal(h.results.length, 1, `the model got '${text}'`);
      assert.equal(h.posts.length, before, `${text} / ${op}`);
      assert.equal(h.cards().length, 1, `${text} / ${op}`);
    }
  });

  test("natural phrasings that run without a card", async () => {
    for (const [first, text, op] of [
      ["süpürge hakkında konuşalım", "artık çalışsın", "start"],
      ["süpürgeyi durdur", "tamam şimdi devam etsin", "start"],
      ["süpürgeyi başlat", "tamam artık dursun", "stop"],
      ["süpürgeyi başlat", "yerine dönsün", "return"],
      ["merhaba", "Pertev, evi bir güzel süpürüver", "start"],
      ["merhaba", "süpürgeyi başlatmanı istiyorum", "start"],
      ["merhaba", "süpürgeyi başlatalım", "start"],
      ["merhaba", "süpürgeyi aç", "start"],
      ["merhaba", "Pertev, hadi, evi süpür", "start"],
      ["merhaba", "süpürgeyi başlat, lütfen", "start"],
      ["merhaba", "robot süpürge, temizliğe başla ve evi süpür", "start"],
      ["merhaba", "bebek uyudu, süpürgeyi kapat", "stop"],
      ["merhaba", "süpürge işini bıraksın", "stop"],
      ["merhaba", "Pertev evine dönsün artık", "return"],
    ] as const) {
      const h = await harness();
      await h.say(first);
      const before = h.posts.length;
      await h.say(text, use(op));
      assert.deepEqual(h.cards(), [], text);
      assert.deepEqual(h.posts.slice(before), sent(op), text);
    }
  });

  test("'sohbeti temizle' right after a vacuum command still asks", async () => {
    const h = await harness();
    await h.say("süpürgeyi durdur");
    await h.say("sohbeti temizle", use("start"));
    assert.equal(h.cards().length, 1);
    assert.deepEqual(h.posts, sent("stop"));
  });

  test("a plug named after the vacuum is not the vacuum, also when the vacuum is called 'Süpürge'", async () => {
    for (const vacuum of [PERTEV, { ...PLAIN, names: "Süpürge", friendly: "Süpürge" }]) {
      for (const text of ["süpürge prizini kapat", "süpürge prizini kapatıver", "süpürge prizini durduruver"]) {
        const h = await harness({ devices: [vacuum, SOCKET] });
        await h.say(text, use("stop"));
        assert.equal(h.cards().length, 1, text);
        assert.deepEqual(h.posts, [], text);
      }
    }
  });

  test("a vacuum with a deny name word always asks; a yes sends it", async () => {
    const h = await harness({ devices: [{ ...PLAIN, names: "Garaj Robotu", friendly: "Garaj Robotu" }] });
    h.approve();
    await h.say("robotu başlat");
    assert.ok(h.cards()[0]?.endsWith(GATE_SUMMARY_SUFFIX.sensitive_target), h.cards()[0]);
    assert.deepEqual(h.posts, sent("start"));
  });

  test("the call cannot be widened: other operations, targets or data are refused before anything runs", async () => {
    const h = await harness();
    const bad: Record<string, unknown>[] = [
      { op: "pause" },
      { op: "START" },
      { op: "vacuum.start" },
      { op: "clean_spot" },
      { op: ["start"] },
      {},
      { op: "start", area: "Salon" },
      { op: "start", entity_id: "vacuum.test_one" },
      { op: "start", entity_id: "lock.front" },
      { op: "start", domain: "lock" },
      { op: "start", target: { area_id: "salon" } },
      { op: "start", data: { fan_speed: "max" } },
      { op: "start", name: ["Pertev", "Çalışma Lambası"] },
      { op: "start", name: "all" },
      { op: "start", name: "Çalışma Lambası" },
      { op: "start", name: "vacuum.test_one" },
    ];
    await h.say("süpürgeyi bir hallet", ...bad.map((args) => ({ tool: "vacuum", args })));
    assert.equal(h.results.length, bad.length);
    h.results.forEach((r, i) => assert.equal(r.isError, true, JSON.stringify(bad[i])));
    assert.deepEqual(h.posts, []);
    assert.deepEqual(h.cards(), []);
  });

  test("the generic action tool keeps asking, vacuum or not", async () => {
    const h = await harness();
    const action = (args: Record<string, unknown>): Use => ({ service: HA, tool: CALL_ACTION, args });
    const calls = [action({ action: "vacuum.start" }), action({ action: "vacuum.stop", target: { entity_id: "vacuum.test_one" } }), action({ domain: "vacuum", service: "return_to_base" }), action({ action: "lock.unlock" })];
    await h.say("süpürgeyi bir hallet", ...calls);
    assert.equal(h.cards().length, calls.length);
    assert.deepEqual(h.remote, []);
  });

  test("the call is logged with its level and the gate's reason, without an entity id", async () => {
    const h = await harness();
    await h.say("süpürgeyi durdur");
    await h.say("yarın temizlik yap", use("start"));
    const log = await h.log();
    assert.match(log, /"tool":"mcp__shadow-vacuum__vacuum","level":"write"/);
    assert.match(log, /\+gate:not_as_said/);
    assert.doesNotMatch(log, /vacuum\.test/);
  });
});

// ------------------------------------------------------------------ configuration

test("services.yaml cannot declare the service, call_action stays confirm, the domain stays unlearnable", () => {
  assert.throws(() => parseServices("services:\n  - name: shadow-vacuum\n    kind: mcp\n    url: http://localhost:1/sse\n    permission: write\n", {}), /reserved/);
  const policy = new PermissionPolicy(SERVICES);
  assert.equal(policy.levelFor(`mcp__${HA}__${CALL_ACTION}`, { action: "vacuum.start" }).level, "confirm");
  assert.ok(NEVER_LEARNABLE_DOMAINS.has("vacuum"));
});

test("without a usable HA_URL or token the service is off", () => {
  const live = async () => ({ text: "", isError: true });
  for (const env of [{}, { HA_URL: BASE }, { HA_URL: "ftp://x", HA_CORE_TOKEN: "t" }]) assert.equal(vacuumService({ env, live, log: () => {} }), undefined);
});
