/**
 * A local Core for the service's integration test (CoreIntegrationTests.cs): the real
 * core/src/server.ts with the real AgentChannel on 127.0.0.1, configured the way
 * docs/13 §1.2 describes for the development Core (`CORE_AGENT_SOURCE=127.0.0.1` and an
 * agent token). Everything else is a stub: no Claude session, no services.
 *
 * Run from core/ (so `tsx` and `ws` resolve from core/node_modules):
 *   CORE_AGENT_TOKEN=<32+ chars> node --import tsx ../deploy/windows/agent/tests/core-harness/agent-core.mts
 * Optional: HARNESS_PING_MS / HARNESS_PONG_TIMEOUT_MS (default 5000 / 15000);
 * HARNESS_SPEECH_BYTES: once an agent is connected, transcribe that many bytes, speak and list the
 * voices through `agent://` (docs/13 §5.2) and print `SPEECH <json>`.
 *
 * stdout, one line each: `LISTENING <port>`, `PC <state>` on every PC state change, and the
 * Core's own log lines prefixed `LOG `. The token is never printed (the Core does not log it).
 * Ends on stdin close or SIGTERM.
 */
import { AgentChannel, loadAgentConfig } from "../../../../../core/src/agent-channel.js";
import { agentAwareFetch } from "../../../../../core/src/agent-fetch.js";
import { loadDeviceTokens } from "../../../../../core/src/auth.js";
import { PcStateTracker } from "../../../../../core/src/pc-state.js";
import { createCoreServer } from "../../../../../core/src/server.js";
import type { Session } from "../../../../../core/src/session.js";
import { PiperTtsClient, WhisperClient } from "../../../../../core/src/speech.js";

const cfg = loadAgentConfig({ CORE_AGENT_TOKEN: process.env.CORE_AGENT_TOKEN, CORE_AGENT_SOURCE: "127.0.0.1" });
if (!cfg.config) {
  process.stderr.write(`agent channel off: ${cfg.warnings.join("; ")}\n`);
  process.exit(2);
}
const out = (line: string) => process.stdout.write(`${line}\n`);
const logger = { info: (m: string) => out(`LOG ${m}`), warn: (m: string) => out(`LOG ${m}`), error: (m: string) => out(`LOG ${m}`) };
const state = new PcStateTracker();
state.subscribe((s) => out(`PC ${s.state}`));
const ms = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const agent = new AgentChannel({
  config: cfg.config,
  state,
  logger,
  version: "0.2.61",
  role: "dev",
  pingIntervalMs: ms("HARNESS_PING_MS", 5_000),
  pongTimeoutMs: ms("HARNESS_PONG_TIMEOUT_MS", 15_000),
});
const speechBytes = Number(process.env.HARNESS_SPEECH_BYTES ?? 0);
if (speechBytes > 0) {
  const fetchFn = agentAwareFetch(() => agent);
  const speech = async () => {
    const { text } = await new WhisperClient("agent://whisper-svc", undefined, undefined, fetchFn).transcribe(Buffer.alloc(speechBytes, 7), "audio/webm;codecs=opus");
    const tts = new PiperTtsClient("agent://tts-svc", undefined, fetchFn);
    const { mime, data } = await tts.synthesize("Merhaba");
    return { text, mime, bytes: data.length, voices: (await tts.voices()).voices };
  };
  const stopWaiting = state.subscribe(() => {
    stopWaiting();
    speech().then((r) => out(`SPEECH ${JSON.stringify(r)}`), (e: unknown) => out(`SPEECH failed ${String(e)}`));
  });
}
const server = createCoreServer({
  // A device token is required by the server; nothing in the test uses /ws.
  tokens: loadDeviceTokens({ DEVICE_TOKEN_HARNESS: "harness-device-token-0123456789" }),
  logger,
  version: "0.2.61",
  agent,
  createSession: (info) => ({ info, handle: async () => {}, close: async () => {} }) as unknown as Session,
});
const { port } = await server.listen(0, "127.0.0.1");
out(`LISTENING ${port}`);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.stdin.on("end", () => void stop());
process.stdin.on("close", () => void stop());
process.stdin.resume();
process.on("SIGTERM", () => void stop());
