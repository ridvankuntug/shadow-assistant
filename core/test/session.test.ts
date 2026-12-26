/**
 * Session flow tests. The Agent SDK, Home Assistant, whisper-svc and tts-svc
 * are all mocked: the mock agent calls the permission gate exactly like the
 * SDK would (`canUseTool(name, input, { signal, toolUseID })`).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { TurnStream, type AgentRunner, type TurnCallbacks, type TurnRequest, type TurnResult } from "../src/agent.js";
import { CLAUDE_LOGIN_TURN_MESSAGE, type ModelLoginWatch } from "../src/claude-login.js";
import { ConversationLog } from "../src/conversation-log.js";
import { PermissionPolicy } from "../src/permissions.js";
import { compileLexicon, type Lexicon } from "../src/pronunciation.js";
import type { ClientFrame, ServerFrame } from "../src/protocol.js";
import type { UsageRecord } from "../src/router.js";
import { parseServices } from "../src/services.js";
import { Session } from "../src/session.js";
import { SpeechServiceError, TTS_MAX_TEXT_CHARS, type SttClient, type TtsClient } from "../src/speech.js";

const base = mkdtempSync(join(tmpdir(), "shadow-session-test-"));
const open: Session[] = [];
after(async () => {
  // Flush every session's log before the temp dir is removed.
  await Promise.all(open.map((s) => s.close("test_end")));
  rmSync(base, { recursive: true, force: true });
});

const HA = "mcp__home-assistant__";
const services = parseServices(
  [
    "services:",
    "  - name: home-assistant",
    "    kind: mcp",
    "    url: http://localhost:1/sse",
    "    permission: confirm",
    "    tools:",
    '      "homeassistant__GetLiveContext": read',
    '      "intent__HassTurnOn": write',
    '      "lock__*": confirm',
  ].join("\n"),
  {},
).services;

type Script = (req: TurnRequest, cb: TurnCallbacks) => Promise<Partial<TurnResult> | void>;

class MockAgent implements AgentRunner {
  calls: TurnRequest[] = [];
  constructor(private script: Script) {}
  async runTurn(req: TurnRequest, cb: TurnCallbacks): Promise<TurnResult> {
    this.calls.push(req);
    const r = (await this.script(req, cb)) ?? {};
    return { text: "", inputTokens: 3, outputTokens: 2, durationMs: 7, sessionId: "sdk-1", ...r };
  }
}

/** Calls the gate like the SDK does. */
function useTool(req: TurnRequest, name: string, input: Record<string, unknown> = {}): Promise<PermissionResult> {
  return Promise.resolve(
    req.canUseTool(name, input, { signal: req.signal, toolUseID: `tu-${name}` } as Parameters<
      TurnRequest["canUseTool"]
    >[2]),
  ) as Promise<PermissionResult>;
}

interface Harness {
  session: Session;
  frames: ServerFrame[];
  agent: MockAgent;
  usage: UsageRecord[];
  log: ConversationLog;
  send(f: ClientFrame): Promise<void>;
  waitFor(pred: (f: ServerFrame) => boolean, ms?: number): Promise<ServerFrame>;
  of<T extends ServerFrame["type"]>(type: T): Extract<ServerFrame, { type: T }>[];
}

let counter = 0;
function harness(
  script: Script,
  opts: {
    readOnly?: boolean;
    stt?: SttClient;
    tts?: TtsClient;
    confirmTimeoutMs?: number;
    pronunciations?: Lexicon;
    modelLogin?: ModelLoginWatch;
  } = {},
): Harness {
  const frames: ServerFrame[] = [];
  const waiters: Array<() => void> = [];
  const agent = new MockAgent(script);
  const usage: UsageRecord[] = [];
  const log = new ConversationLog(join(base, `data-${++counter}`));
  const session = new Session(
    {
      agent,
      policy: new PermissionPolicy(services, { readOnly: opts.readOnly }),
      router: { route: () => ({ model: "test-model" }), onUsage: (u) => usage.push(u) },
      stt: opts.stt ?? { transcribe: async () => ({ text: "" }) },
      tts: opts.tts ?? {
        synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }),
        voices: async () => ({ default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] }),
      },
      log,
      logger: { info: () => {}, warn: () => {} },
      confirmTimeoutMs: opts.confirmTimeoutMs ?? 5_000,
      pronunciations: opts.pronunciations,
      modelLogin: opts.modelLogin,
    },
    { sessionId: `s${counter}`, device: "browser" },
    (f) => {
      frames.push(f);
      waiters.splice(0).forEach((w) => w());
    },
  );
  open.push(session);
  return {
    session,
    frames,
    agent,
    usage,
    log,
    send: (f) => session.handle(f),
    waitFor: (pred, ms = 2000) =>
      new Promise((res, rej) => {
        const check = () => {
          const f = frames.find(pred);
          if (f) res(f);
          else waiters.push(check);
        };
        setTimeout(() => rej(new Error("timeout waiting for frame")), ms).unref();
        check();
      }),
    of: (type) => frames.filter((f) => f.type === type) as never,
  };
}

const sessionLines = (h: Harness) => {
  const root = join(h.log.dataDir, "conversations");
  const day = readdirSync(root)[0] as string;
  const file = readdirSync(join(root, day))[0] as string;
  return readFileSync(join(root, day, file), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

test("text turn streams deltas, done, state idle; usage recorded", async () => {
  const h = harness(async (_req, cb) => {
    cb.onDelta("Mer");
    cb.onDelta("haba");
    return { text: "Merhaba" };
  });
  await h.send({ type: "user_text", id: "t1", text: "selam" });
  assert.deepEqual(
    h.frames.map((f) => f.type),
    ["state", "assistant_delta", "assistant_delta", "assistant_done", "state"],
  );
  assert.deepEqual(h.of("assistant_done")[0], { type: "assistant_done", id: "t1", text: "Merhaba" });
  assert.equal(h.of("state")[0]?.state, "thinking");
  assert.equal(h.of("state")[1]?.state, "idle");
  assert.equal(h.agent.calls[0]?.model, "test-model");
  assert.deepEqual(h.usage[0], {
    turnId: "t1",
    sessionId: h.session.info.sessionId,
    tier: 2,
    model: "test-model",
    inputTokens: 3,
    outputTokens: 2,
    cacheReadTokens: undefined,
    cacheWriteTokens: undefined,
    durationMs: 7,
    costUsd: undefined,
    services: [],
    tools: [],
    outcome: "done",
  });

  // Second turn resumes the SDK session for conversation context.
  await h.send({ type: "user_text", id: "t2", text: "tekrar" });
  assert.equal(h.agent.calls[1]?.resume, "sdk-1");
  await h.session.close("test");
  const kinds = sessionLines(h).map((l) => l.kind);
  assert.deepEqual(kinds.slice(0, 5), ["session_start", "user", "route", "assistant", "usage"]);
  assert.equal(kinds.at(-1), "session_end");
});

test("read tool is allowed; write allowed and recorded; builtin denied", async () => {
  const results: PermissionResult[] = [];
  const h = harness(async (req, cb) => {
    results.push(await useTool(req, `${HA}homeassistant__GetLiveContext`));
    cb.onToolResult?.("tu", `${HA}homeassistant__GetLiveContext`, false);
    results.push(await useTool(req, `${HA}intent__HassTurnOn`, { name: "lamba" }));
    results.push(await useTool(req, "Bash", { command: "rm -rf /" }));
    return { text: "tamam" };
  });
  await h.send({ type: "user_text", id: "t1", text: "x" });
  assert.deepEqual(results.map((r) => r.behavior), ["allow", "allow", "deny"]);
  assert.deepEqual(
    h.of("tool").map((f) => `${f.name}:${f.status}`),
    ["homeassistant__GetLiveContext:started", "homeassistant__GetLiveContext:done", "intent__HassTurnOn:started", "Bash:denied"],
  );
  await h.session.close("test");
  const perms = sessionLines(h).filter((l) => l.kind === "permission");
  assert.deepEqual(
    perms.map((p) => `${p.level}:${p.decision}`),
    ["read:allow", "write:allow", "deny:deny"],
  );
  const write = sessionLines(h).find((l) => l.kind === "tool_call" && l.level === "write");
  assert.deepEqual(write?.input, { name: "lamba" });
});

test("write gate: a service without target_check is unchanged in a question turn (docs/14)", async () => {
  const results: PermissionResult[] = [];
  const h = harness(async (req) => {
    results.push(await useTool(req, `${HA}intent__HassTurnOn`, { name: "Bahçe Pompası" }));
    return { text: "tamam" };
  });
  await h.send({ type: "user_text", id: "t1", text: "hangi cihazlar açık?" });
  assert.deepEqual(results.map((r) => r.behavior), ["allow"]);
  assert.equal(h.of("confirm_request").length, 0);
  await h.session.close("test");
  const call = sessionLines(h).find((l) => l.kind === "tool_call");
  assert.equal(call?.level, "write");
  assert.doesNotMatch(String(call?.reason), /gate/);
});

test("read-only mode denies write and confirm without asking", async () => {
  const results: PermissionResult[] = [];
  const h = harness(
    async (req) => {
      results.push(await useTool(req, `${HA}homeassistant__GetLiveContext`));
      results.push(await useTool(req, `${HA}intent__HassTurnOn`));
      results.push(await useTool(req, `${HA}lock__HassUnlock`));
    },
    { readOnly: true },
  );
  await h.send({ type: "user_text", id: "t1", text: "x" });
  assert.deepEqual(results.map((r) => r.behavior), ["allow", "deny", "deny"]);
  assert.equal(h.of("confirm_request").length, 0);
});

/** Starts a turn that hits a confirm tool and reports the gate result. */
function confirmTurn(toolName = `${HA}lock__HassUnlock`) {
  let gateResult: Promise<PermissionResult> | undefined;
  const script: Script = async (req) => {
    gateResult = useTool(req, toolName, { name: "kapı" });
    const r = await gateResult;
    return { text: r.behavior === "allow" ? "açıldı" : "açmadım" };
  };
  return { script, result: () => gateResult as Promise<PermissionResult> };
}

test("confirm approved by button", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  assert.equal(req.id, "t1");
  assert.equal(req.tool, "lock__HassUnlock");
  assert.match(req.summary, /çalıştırılsın mı/);
  assert.ok(req.expiresAt > Date.now());
  assert.ok(h.of("state").some((s) => s.state === "awaiting_confirm"));
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: true });
  await turn;
  assert.equal((await c.result()).behavior, "allow");
  assert.deepEqual(h.of("confirm_resolved"), [{ type: "confirm_resolved", requestId: req.requestId, approved: true, by: "button" }]);
  const states = h.of("state").map((s) => s.state);
  assert.deepEqual(states, ["thinking", "awaiting_confirm", "thinking", "idle"]);
});

test("confirm denied by button", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: false });
  await turn;
  assert.equal((await c.result()).behavior, "deny");
  assert.ok(h.of("tool").some((t) => t.status === "denied"));
});

test("unknown tool → confirm", async () => {
  const c = confirmTurn("mcp__mystery__do_something");
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "x" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: false });
  await turn;
});

test("confirm answered by voice (evet / hayır)", async () => {
  for (const [spoken, expected] of [
    ["Evet.", "allow"],
    ["hayır", "deny"],
  ] as const) {
    const c = confirmTurn();
    const h = harness(c.script, { stt: { transcribe: async () => ({ text: spoken }) } });
    const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
    const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
    await h.send({ type: "audio", id: "t2", mime: "audio/webm", data: Buffer.from("fake").toString("base64") });
    await turn;
    assert.equal((await c.result()).behavior, expected, spoken);
    assert.deepEqual(h.of("transcript")[0], { type: "transcript", id: "t2", text: spoken });
    const resolved = h.of("confirm_resolved");
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0]?.by, "voice");
    assert.equal(resolved[0]?.requestId, req.requestId);
    assert.equal(h.agent.calls.length, 1, "voice answer must not start a new turn");
  }
});

test("non-answer speech while awaiting confirm → busy, confirm stays pending", async () => {
  const c = confirmTurn();
  const h = harness(c.script, { stt: { transcribe: async () => ({ text: "salondaki ışığı da kapat" }) } });
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  await h.send({ type: "audio", id: "t2", mime: "audio/webm", data: "ZmFrZQ==" });
  assert.equal(h.of("error").at(-1)?.code, "busy");
  assert.equal(h.of("confirm_resolved").length, 0);
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: false });
  await turn;
});

// T97.1: the phone sends what its own recognizer understood as `user_text`; that must never be a voice answer.
test("text never answers a confirm: evet as user_text → busy, confirm stays pending", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  for (const [id, text] of [["t2", "evet"], ["t3", "evet hep bu"], ["t4", "onayla"], ["t5", "hayır"]] as const) {
    await h.send({ type: "user_text", id, text });
    assert.equal(h.of("error").at(-1)?.code, "busy", text);
    // T98.1: neither does the mark that the phone heard it.
    await h.send({ type: "user_text", id: `${id}-heard`, text, onDevice: true });
    assert.deepEqual([h.of("error").at(-1)?.id, h.of("error").at(-1)?.code], [`${id}-heard`, "busy"], text);
  }
  assert.equal(h.of("confirm_resolved").length, 0);
  assert.equal(h.agent.calls.length, 1);
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: false });
  await turn;
  assert.equal((await c.result()).behavior, "deny");
});

test("confirm times out → denied by timeout", async () => {
  const c = confirmTurn();
  const h = harness(c.script, { confirmTimeoutMs: 30 });
  await h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  assert.equal((await c.result()).behavior, "deny");
  assert.equal(h.of("confirm_resolved")[0]?.by, "timeout");
  assert.equal(h.of("confirm_resolved")[0]?.approved, false);
});

test("button vs voice race: first wins, resolved once", async () => {
  const c = confirmTurn();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const h = harness(c.script, {
    stt: {
      transcribe: async () => {
        await gate; // voice arrives after the button
        return { text: "evet" };
      },
    },
  });
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  const req = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  const voice = h.send({ type: "audio", id: "t2", mime: "audio/webm", data: "ZmFrZQ==" });
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: false });
  release();
  await voice;
  await turn;
  assert.equal((await c.result()).behavior, "deny");
  assert.deepEqual(h.of("confirm_resolved").map((r) => r.by), ["button"]);
  // A late duplicate button press is ignored too.
  await h.send({ type: "confirm_response", requestId: req.requestId, approved: true });
  assert.equal(h.of("confirm_resolved").length, 1);
});

test("busy while a turn runs; cancel aborts and denies pending confirm", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  await h.waitFor((f) => f.type === "confirm_request");
  await h.send({ type: "user_text", id: "t2", text: "başka" });
  assert.deepEqual(h.of("error").at(-1), { type: "error", id: "t2", code: "busy", message: "a turn is already running" });
  await h.send({ type: "cancel", id: "t1" });
  await turn;
  assert.equal((await c.result()).behavior, "deny");
  // cancel is reported as a client action on the wire; the log keeps "cancel".
  assert.deepEqual(
    h.of("confirm_resolved").map((r) => `${r.by}:${r.approved}`),
    ["button:false"],
  );
  await h.session.close("test");
  assert.ok(sessionLines(h).some((l) => l.kind === "permission" && l.by === "cancel" && l.decision === "deny"));
  assert.equal(h.agent.calls[0]?.signal.aborted, true);
  assert.equal(h.of("state").at(-1)?.state, "idle");
});

test("model error → error model_error, back to idle", async () => {
  const h = harness(async () => ({ error: "authentication_failed" }));
  await h.send({ type: "user_text", id: "t1", text: "x" });
  assert.equal(h.of("error")[0]?.code, "model_error");
  assert.equal(h.of("state").at(-1)?.state, "idle");
  const h2 = harness(async () => {
    throw new Error("boom");
  });
  await h2.send({ type: "user_text", id: "t1", text: "x" });
  assert.equal(h2.of("error")[0]?.code, "model_error");
});

test("T20 legacy path: errorKind login → error model_login (Turkish text) and the watch is told; success tells it back", async () => {
  const calls: string[] = [];
  const modelLogin: ModelLoginWatch = { turnFailed: () => calls.push("failed"), turnSucceeded: () => calls.push("ok") };
  let n = 0;
  const h = harness(async (_req, cb) => {
    if (++n === 1) return { error: "assistant error: authentication_failed", errorKind: "login" };
    cb.onDelta("Tamam.");
  }, { modelLogin });
  await h.send({ type: "user_text", id: "t1", text: "x" });
  const err = h.of("error")[0];
  assert.equal(err?.code, "model_login");
  assert.equal(err?.message, CLAUDE_LOGIN_TURN_MESSAGE);
  await h.send({ type: "user_text", id: "t2", text: "y" });
  assert.deepEqual(calls, ["failed", "ok"]);
  assert.equal(h.of("state").at(-1)?.state, "idle");
});

test("T20 legacy path: authentication_failed then a successful result is a success (as the persistent path)", async () => {
  const calls: string[] = [];
  const modelLogin: ModelLoginWatch = { turnFailed: () => calls.push("failed"), turnSucceeded: () => calls.push("ok") };
  // The real TurnStream of SdkAgentRunner.runTurn, fed the SDK messages of such a turn.
  const h = harness(async (_req, cb) => {
    const s = new TurnStream(cb);
    s.consume({ type: "assistant", parent_tool_use_id: null, session_id: "s1", error: "authentication_failed", message: { content: [] } } as unknown as SDKMessage);
    s.consume({ type: "result", subtype: "success", is_error: false, result: "Tamam.", session_id: "s1", duration_ms: 5, usage: { input_tokens: 1, output_tokens: 1 } } as unknown as SDKMessage);
    return s.result(0);
  }, { modelLogin });
  await h.send({ type: "user_text", id: "t1", text: "x" });
  assert.deepEqual(calls, ["ok"]);
  assert.equal(h.of("error").length, 0);
  assert.equal(h.of("assistant_done")[0]?.text, "Tamam.");
});

test("audio turn: transcript then handled like user_text", async () => {
  const h = harness(async (req, cb) => {
    cb.onDelta(`echo:${req.prompt}`);
  }, { stt: { transcribe: async () => ({ text: "evde sıcaklık kaç" }) } });
  await h.send({ type: "audio", id: "t1", mime: "audio/webm", data: "ZmFrZQ==" });
  assert.deepEqual(h.of("transcript")[0], { type: "transcript", id: "t1", text: "evde sıcaklık kaç" });
  assert.equal(h.of("assistant_done")[0]?.text, "echo:evde sıcaklık kaç");
});

test("stt unavailable / bad audio / empty transcript", async () => {
  const h = harness(async () => {}, {
    stt: {
      transcribe: async () => {
        throw new SpeechServiceError("stt_unavailable", "whisper-svc: service unreachable");
      },
    },
  });
  await h.send({ type: "audio", id: "t1", mime: "audio/webm", data: "ZmFrZQ==" });
  assert.equal(h.of("error")[0]?.code, "stt_unavailable");
  await h.send({ type: "audio", id: "t2", mime: "audio/webm", data: "not base64!" });
  assert.equal(h.of("error")[1]?.code, "bad_request");
  const h2 = harness(async () => {});
  await h2.send({ type: "audio", id: "t1", mime: "audio/webm", data: "ZmFrZQ==" });
  assert.equal(h2.of("error")[0]?.code, "bad_request");
  assert.equal(h2.agent.calls.length, 0);
});

test("speak → speech or tts_unavailable", async () => {
  const h = harness(async () => {});
  await h.send({ type: "speak", id: "t1", text: "merhaba" });
  assert.deepEqual(h.of("speech")[0], { type: "speech", id: "t1", mime: "audio/wav", data: Buffer.from("RIFF").toString("base64") });
  const h2 = harness(async () => {}, {
    tts: {
      synthesize: async () => {
        throw new SpeechServiceError("tts_unavailable", "tts-svc: service unreachable");
      },
      voices: async () => {
        throw new SpeechServiceError("tts_unavailable", "tts-svc: service unreachable");
      },
    },
  });
  await h2.send({ type: "speak", id: "t1", text: "merhaba" });
  assert.equal(h2.of("error")[0]?.code, "tts_unavailable");
});

test("history and ping", async () => {
  const h = harness(async (_r, cb) => cb.onDelta("cevap"));
  await h.send({ type: "user_text", id: "t1", text: "soru" });
  await h.send({ type: "history_request", limit: 10 });
  const hist = h.of("history")[0];
  assert.deepEqual(hist?.items.map((i) => `${i.role}:${i.text}`), ["user:soru", "assistant:cevap"]);
  await h.send({ type: "ping" });
  assert.equal(h.frames.at(-1)?.type, "pong");
});

test("close denies pending confirms and aborts the turn", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  await h.waitFor((f) => f.type === "confirm_request");
  await h.session.close("socket_closed");
  await turn;
  assert.equal((await c.result()).behavior, "deny");
});

/** A controllable fake whisper: each transcribe() waits for release(text). */
function heldStt() {
  const queue: Array<(text: string) => void> = [];
  let signal: AbortSignal | undefined;
  const stt: SttClient = {
    transcribe: (_a, _m, s) =>
      new Promise((res, rej) => {
        signal = s;
        s?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
        queue.push((text) => res({ text }));
      }),
  };
  return { stt, release: (text: string) => queue.shift()?.(text), signal: () => signal, waiting: () => queue.length };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

test("voice answer is bound to the confirm open when spoken, not a later one", async () => {
  const held = heldStt();
  const results: PermissionResult[] = [];
  const h = harness(
    async (req) => {
      results.push(await useTool(req, `${HA}lock__HassUnlock`, { name: "A" }));
      results.push(await useTool(req, `${HA}lock__HassLock`, { name: "B" }));
    },
    { stt: held.stt },
  );
  const turn = h.send({ type: "user_text", id: "t1", text: "x" });
  const reqA = (await h.waitFor((f) => f.type === "confirm_request")) as Extract<ServerFrame, { type: "confirm_request" }>;
  const voice = h.send({ type: "audio", id: "t2", mime: "audio/webm", data: "ZmFrZQ==" });
  await tick();
  // A is answered by the button while whisper is still working; B opens.
  await h.send({ type: "confirm_response", requestId: reqA.requestId, approved: false });
  const reqB = (await h.waitFor(
    (f) => f.type === "confirm_request" && f.requestId !== reqA.requestId,
  )) as Extract<ServerFrame, { type: "confirm_request" }>;
  held.release("evet");
  await voice;
  assert.equal(h.of("confirm_resolved").length, 1, "the late 'evet' must not resolve B");
  await h.send({ type: "confirm_response", requestId: reqB.requestId, approved: false });
  await turn;
  assert.deepEqual(results.map((r) => r.behavior), ["deny", "deny"]);
  assert.deepEqual(h.of("confirm_resolved").map((r) => r.by), ["button", "button"]);
  assert.equal(h.agent.calls.length, 1);
});

test("cancel during transcription: no transcript, no turn", async () => {
  const held = heldStt();
  const h = harness(async () => ({ text: "should not run" }), { stt: held.stt });
  const voice = h.send({ type: "audio", id: "t1", mime: "audio/webm", data: "ZmFrZQ==" });
  await tick();
  await h.send({ type: "cancel", id: "t1" });
  await voice;
  assert.equal(held.signal()?.aborted, true, "whisper request is aborted");
  held.release("ışığı kapat");
  await tick();
  assert.equal(h.agent.calls.length, 0);
  assert.equal(h.of("transcript").length, 0);
  assert.equal(h.of("error").length, 0);
});

test("close waits for the aborted turn and writes session_end last", async () => {
  const c = confirmTurn();
  const h = harness(c.script);
  const turn = h.send({ type: "user_text", id: "t1", text: "kapıyı aç" });
  await h.waitFor((f) => f.type === "confirm_request");
  await h.session.close("socket_closed");
  await turn;
  const kinds = sessionLines(h).map((l) => l.kind);
  assert.equal(kinds.at(-1), "session_end");
  assert.ok(kinds.includes("usage"));
});

test("frames arriving after close() start no turn and write nothing after session_end", async () => {
  const held = heldStt();
  const h = harness(async () => ({ text: "should not run" }), { stt: held.stt });
  await h.session.close("socket_closed");
  await h.send({ type: "user_text", id: "late1", text: "ışığı kapat" });
  await h.send({ type: "audio", id: "late2", mime: "audio/webm", data: "ZmFrZQ==" });
  await tick();
  assert.equal(h.agent.calls.length, 0);
  assert.equal(held.waiting(), 0, "no transcription is started after close");
  assert.equal(h.frames.length, 0);
  const kinds = sessionLines(h).map((l) => l.kind);
  assert.deepEqual(kinds, ["session_start", "session_end"]);
});

test("close() while transcribing: the utterance never becomes a turn", async () => {
  const held = heldStt();
  const h = harness(async () => ({ text: "should not run" }), { stt: held.stt });
  const voice = h.send({ type: "audio", id: "t1", mime: "audio/webm", data: "ZmFrZQ==" });
  await tick();
  await h.session.close("socket_closed");
  held.release("ışığı kapat");
  await voice;
  assert.equal(h.agent.calls.length, 0);
  assert.equal(sessionLines(h).map((l) => l.kind).at(-1), "session_end");
});

test("speak passes the requested voice, speed and steps to the tts client", async () => {
  const seen: unknown[] = [];
  const h = harness(async () => {}, {
    tts: {
      synthesize: async (_text, _signal, voice, tuning) => {
        seen.push([voice, tuning?.speed, tuning?.steps]);
        return { mime: "audio/wav", data: Buffer.from("RIFF") };
      },
      voices: async () => ({ default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] }),
    },
  });
  await h.send({ type: "speak", id: "t1", text: "merhaba", voice: "tr_TR-fettah-medium", speed: 1.2, steps: 10 });
  await h.send({ type: "speak", id: "t2", text: "merhaba" });
  assert.deepEqual(seen, [["tr_TR-fettah-medium", 1.2, 10], [undefined, undefined, undefined]]);
  assert.equal(h.of("speech").length, 2);
});

test("speak sends the lexicon-rewritten text to tts-svc; turns, frames and logs keep the original", async () => {
  const spoken: string[] = [];
  const pronunciations = compileLexicon([{ from: "Shadow", to: "Şadov" }]).lexicon;
  const h = harness(async (_req, cb) => {
    cb.onDelta("Ben Shadow.");
    return { text: "Ben Shadow." };
  }, {
    pronunciations,
    tts: {
      synthesize: async (text) => {
        spoken.push(text);
        return { mime: "audio/wav", data: Buffer.from("RIFF") };
      },
      voices: async () => ({ default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] }),
    },
  });
  await h.send({ type: "speak", id: "t1", text: "Merhaba, ben Shadow. Shadow'a sor, SHADOW’u dinle; Shadowlar değil." });
  await h.send({ type: "speak", id: "t2", text: "merhaba" });
  assert.deepEqual(spoken, ["Merhaba, ben Şadov. Şadov'a sor, Şadov’u dinle; Shadowlar değil.", "merhaba"]);
  assert.deepEqual(
    h.of("speech").map((f) => f.id),
    ["t1", "t2"],
  );

  // A turn mentioning Shadow is untouched: the model gets and the client sees "Shadow".
  await h.send({ type: "user_text", id: "u1", text: "Shadow'a merhaba" });
  await h.waitFor((f) => f.type === "state" && f.state === "idle");
  assert.ok(h.agent.calls[0]?.prompt.includes("Shadow'a merhaba"));
  await h.session.close("test");
  const lines = sessionLines(h);
  const logged = JSON.stringify(lines);
  assert.ok(logged.includes("Shadow'a merhaba"));
  assert.ok(!logged.includes("Şadov"));
  assert.ok(!JSON.stringify(h.frames).includes("Şadov"));
});

test("speak without a lexicon sends the text unchanged", async () => {
  const spoken: string[] = [];
  const h = harness(async () => {}, {
    tts: {
      synthesize: async (text) => {
        spoken.push(text);
        return { mime: "audio/wav", data: Buffer.from("RIFF") };
      },
      voices: async () => ({ default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] }),
    },
  });
  await h.send({ type: "speak", id: "t1", text: "Ben Shadow." });
  assert.deepEqual(spoken, ["Ben Shadow."]);
});

test("speak clips the lexicon-lengthened text to tts-svc's limit at a sentence boundary", async () => {
  const spoken: string[] = [];
  const pronunciations = compileLexicon([{ from: "Shadow", to: "Şadov Şadov Şadov" }]).lexicon;
  const h = harness(async () => {}, {
    pronunciations,
    tts: {
      synthesize: async (text) => {
        spoken.push(text);
        return { mime: "audio/wav", data: Buffer.from("RIFF") };
      },
      voices: async () => ({ default: "tr_TR-dfki-medium", voices: ["tr_TR-dfki-medium"] }),
    },
  });
  // 1980 chars as clipped by the client; the lexicon pushes it past 2000.
  const sentence = "Ben Shadow, merhaba. "; // 21 chars
  const text = sentence.repeat(94).trim() + " Shadow"; // 1980 chars
  assert.equal(text.length, 1980);
  await h.send({ type: "speak", id: "t1", text });
  // Longer than tts-svc's max even before the lexicon (Core accepts up to 4000).
  await h.send({ type: "speak", id: "t2", text: "a ".repeat(1999) + "b" });
  assert.equal(spoken.length, 2);
  assert.ok(spoken[0]!.length <= TTS_MAX_TEXT_CHARS);
  assert.ok(spoken[0]!.endsWith("merhaba."), "cut at a sentence end");
  assert.ok(spoken[0]!.startsWith("Ben Şadov Şadov Şadov, merhaba."));
  assert.ok(spoken[1]!.length <= TTS_MAX_TEXT_CHARS && spoken[1]!.endsWith("a"));
  assert.deepEqual(
    h.of("speech").map((f) => f.id),
    ["t1", "t2"],
  );
  assert.equal(h.of("error").length, 0);
});

test("voices → voices frame with labels, or error tts_unavailable with the id", async () => {
  const h = harness(async () => {}, {
    tts: {
      synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }),
      voices: async () => ({
        default: "tr_TR-dfki-medium",
        voices: ["tr_TR-dfki-medium", "tr_TR-fahrettin-medium", "tr_TR-fettah-medium"],
      }),
    },
  });
  await h.send({ type: "voices", id: "v1" });
  assert.deepEqual(h.of("voices")[0], {
    type: "voices",
    id: "v1",
    default: "tr_TR-dfki-medium",
    voices: [
      { id: "tr_TR-dfki-medium", label: "DFKI (orta kalite)", quality: "medium" },
      { id: "tr_TR-fahrettin-medium", label: "Fahrettin (orta kalite)", quality: "medium" },
      { id: "tr_TR-fettah-medium", label: "Fettah (orta kalite)", quality: "medium" },
    ],
  });
  const h2 = harness(async () => {}, {
    tts: {
      synthesize: async () => ({ mime: "audio/wav", data: Buffer.from("RIFF") }),
      voices: async () => {
        throw new SpeechServiceError("tts_unavailable", "tts-svc is not ready (503)");
      },
    },
  });
  await h2.send({ type: "voices", id: "v2" });
  assert.deepEqual(h2.of("error")[0], { type: "error", id: "v2", code: "tts_unavailable", message: "tts-svc is not ready (503)" });
  assert.equal(h2.of("voices").length, 0);
});
