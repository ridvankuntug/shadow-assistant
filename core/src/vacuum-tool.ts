/**
 * The built-in `shadow-vacuum` service and its one tool `vacuum` (T94): start, stop or send home
 * the robot vacuum Home Assistant exposes to Assist, without a confirmation card.
 *
 * Why a tool of its own: `homeassistant__call_action` stays `confirm`, because a level that depends
 * on its arguments would have to be proven tight for every spelling HA accepts. Here the domain, the
 * three services and the body are fixed in code; the caller chooses only an `op` and, among exposed
 * vacuums, a name, and any other argument is refused (`strict`).
 *
 * - Level `write`, code-fixed (reserved name), behind the write gate: a question turn, a vacuum the
 *   user did not speak of, and a room / time / negation ask first (vacuum.ts `vacuumGate`).
 * - Target: the live context gives the exposed vacuums with their names and aliases, but no entity
 *   id. The id is read from `GET /api/states`, and only when it is proven to be the exposed one
 *   (`entityIdOf`); otherwise nothing is sent.
 * - Then one `POST /api/services/vacuum/<service>` with only `entity_id`. No retry, no redirect.
 *   HA answers an error status when the device does not support or refuses the command.
 * - Logs and texts never hold the URL, the token, an entity id or HA's error text.
 */
import { z } from "zod";
import type { AuthGate } from "./auth-gate.js";
import type { DirectOutcome } from "./direct.js";
import { externalText } from "./external-text.js";
import { parseLiveContext, type LiveEntity } from "./live-context.js";
import type { DirectToolResult } from "./mcp-direct.js";
import { userTextOf, type GatewaySource, type LocalTool, type LocalToolResult } from "./mcp-gateway.js";
import type { PcCallReport } from "./pc/direct.js";
import type { DirectPlan } from "./router-config.js";
import type { ServiceDef } from "./services.js";
import { cleanTurkish, fold } from "./turkish.js";
import { claimVacuumName, genericNameTaken, pickVacuum, VACUUM_OPS, VACUUM_SERVICE, VACUUM_TOOL, vacuumsOf, type VacuumClaim, type VacuumOp } from "./vacuum.js";
import { weatherBaseUrl, type WeatherFetch } from "./weather.js";

const HA_SERVICE: Readonly<Record<VacuumOp, string>> = { start: "start", stop: "stop", return: "return_to_base" };
const VACUUM_ID = /^vacuum\.[a-z0-9_]+$/;
const TIMEOUT_MS = 15_000;
/** The router's names are read again in the background when a claim finds them older than this. */
export const VACUUM_NAMES_TTL_MS = 5 * 60_000;
/** After a failed read, the next claim may try again this much later. */
const RETRY_MS = 10_000;

const DONE: Readonly<Record<VacuumOp, string>> = {
  start: "temizliği başlatma komutunu gönderdim",
  stop: "durdurma komutunu gönderdim",
  return: "istasyona dönme komutunu gönderdim",
};
const ASK: Readonly<Record<VacuumOp, string>> = {
  start: "tüm evi temizlemeye başlasın mı?",
  stop: "dursun mu?",
  return: "istasyona dönsün mü?",
};

export const VACUUM_TEXT = {
  none: "Home Assistant'ta kullanabileceğim bir robot süpürge bulamadım.",
  unreachable: "Ev sistemine şu an ulaşamıyorum; süpürgeye komut gönderilmedi.",
  auth: "Home Assistant erişim anahtarını reddetti; süpürgeye komut gönderilmedi.",
  offline: "Robot süpürge şu an çevrimdışı görünüyor; komut gönderilmedi.",
  unresolved: "Robot süpürgeyi Home Assistant'ta kesin olarak eşleştiremedim; komut gönderilmedi.",
  hidden: "Home Assistant'ta bana açılmamış başka bir süpürge de var; yanlış cihaza gitmesin diye komut göndermedim.",
  refused: "Home Assistant bu komutu kabul etmedi; süpürge komutu uygulamadı.",
  unknown: "Home Assistant'tan yanıt gelmedi; komutun süpürgeye ulaşıp ulaşmadığını bilmiyorum.",
  sent: (label: string, op: VacuumOp) => `Tamam, ${label} için ${DONE[op]}.`,
} as const;

const DESCRIPTION =
  "Robot süpürgeyi (Home Assistant'taki vacuum cihazı; kullanıcı süpürge, robot süpürge ya da kendi adıyla anar) yönetir. " +
  "op: start = temizliği başlat (temizle, temizlik yap, süpür, başlat, çalıştır, devam et); stop = durdur (duraklat, beklet, dur; " +
  "ayrı bir duraklatma yoktur); return = bitir ve istasyona dön (bitir, şarja dön, yerine dön). Süpürge için yalnız bu aracı kullan, " +
  "genel eylem aracını kullanma. Yalnız tüm ev için ve hemen çalışır: oda, zaman ya da program seçemez; öyle bir istekte çağırma, " +
  "bunu yapamadığını söyle. Sohbeti, listeyi ya da başka bir şeyi temizleme istekleri için değildir. " +
  "name yalnız birden çok süpürge varsa gerekir. Süpürgenin durumunu (temizliyor, dönüyor, istasyonda) bu araç değil canlı bağlam gösterir.";

/**
 * What the model reads after a command. HA answers 200 also when the device refused, and its state
 * follows only with the next poll (about a minute), so "dönüyor" cannot be said here; a later
 * question is answered from the live context.
 */
export const VACUUM_SENT_NOTE =
  "Komut süpürgeye gönderildi. Tek kısa cümleyle komutu gönderdiğini söyle ve orada bitir: doğrulayamadığını ya da göremediğini ekleme, " +
  "işin başladığını ya da bittiğini de söyleme. Kullanıcı sonra süpürgenin durumundan söz ederse canlı bağlamı oku ve gördüğünü söyle " +
  "(cleaning = temizliyor, returning = istasyona dönüyor, docked = istasyonda, paused ya da idle = duruyor; ama şarj sensörü şarj edildiğini gösteriyorsa istasyonuna dönmüştür); durum bir dakikaya kadar geç yenilenir.";

type Failure = "unreachable" | "auth" | "refused" | "unknown";
class VacuumError extends Error {
  constructor(readonly failure: Failure) {
    super(`vacuum: ${failure}`);
  }
}

export interface VacuumHaOptions {
  baseUrl: string;
  token: string;
  authGate?: AuthGate;
  fetch?: WeatherFetch;
  timeoutMs?: number;
  log?: (level: "info" | "warn", message: string) => void;
}

/** The only two requests this service can make (header). Throws VacuumError only. */
class VacuumHa {
  constructor(private readonly o: VacuumHaOptions) {}

  /** Every `vacuum.*` state: its id and folded friendly name. */
  async states(signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    const res = await this.request("states", "GET", "/api/states", undefined, signal);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    if (!Array.isArray(body)) {
      this.o.log?.("warn", "[shadow-vacuum] states response not usable");
      throw new VacuumError("unreachable");
    }
    this.o.authGate?.accepted();
    return body.flatMap((s: { entity_id?: unknown; attributes?: { friendly_name?: unknown } } | null) =>
      typeof s?.entity_id === "string" && VACUUM_ID.test(s.entity_id) ? [{ id: s.entity_id, name: nameKey(s.attributes?.friendly_name) }] : [],
    );
  }

  async run(op: VacuumOp, id: string, signal?: AbortSignal): Promise<void> {
    if (!VACUUM_ID.test(id)) throw new VacuumError("unreachable");
    const res = await this.request(op, "POST", `/api/services/vacuum/${HA_SERVICE[op]}`, JSON.stringify({ entity_id: id }), signal);
    void res.body?.cancel().catch(() => undefined);
  }

  private async request(what: string, method: "GET" | "POST", path: string, body: string | undefined, outer?: AbortSignal) {
    if (this.o.authGate && !this.o.authGate.tryAttempt()) throw new VacuumError("auth");
    const timeout = AbortSignal.timeout(this.o.timeoutMs ?? TIMEOUT_MS);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.o.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) };
    const doFetch: WeatherFetch = this.o.fetch ?? ((url, init) => fetch(url, init));
    let res: Awaited<ReturnType<WeatherFetch>>;
    try {
      res = await doFetch(`${this.o.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: outer ? AbortSignal.any([timeout, outer]) : timeout,
        redirect: "error",
      });
    } catch {
      // Never the error's text: it can hold the URL. A command without an answer may still have arrived.
      this.o.log?.("warn", `[shadow-vacuum] ${what} request got no answer`);
      throw new VacuumError(method === "POST" ? "unknown" : "unreachable");
    }
    if (res.ok) return res;
    void res.body?.cancel().catch(() => undefined);
    this.o.log?.("warn", `[shadow-vacuum] ${what} request failed (HTTP ${res.status})`);
    if (res.status === 401 || res.status === 403) {
      this.o.authGate?.rejectedNow();
      throw new VacuumError("auth");
    }
    if (method === "GET") throw new VacuumError("unreachable");
    // 502-504 come from something in front of HA: whether the command arrived is not known.
    throw new VacuumError(res.status >= 502 && res.status <= 504 ? "unknown" : "refused");
  }
}

const nameKey = (v: unknown) => (typeof v === "string" ? fold(cleanTurkish(v)) : "");

/**
 * The id behind one exposed vacuum, or why it is not proven. The live context has names but no
 * ids, `/api/states` has ids but not which entities are exposed. Every exposed vacuum has a state,
 * so only when there are as many states as exposed vacuums is each of them surely an exposed one;
 * with a hidden vacuum in the home nothing is sent (names alone prove nothing: "Robot, X1" may be
 * one name or a name and an alias). Then one vacuum needs no name, and several need one state each.
 */
export function entityIdOf(
  entity: LiveEntity,
  exposed: readonly LiveEntity[],
  states: ReadonlyArray<{ id: string; name: string }>,
): { id: string } | "hidden" | "unresolved" {
  if (states.length > exposed.length) return "hidden";
  if (states.length < exposed.length) return "unresolved";
  if (states.length === 1) return states[0] as { id: string };
  // A friendly name with commas arrives split: compare it with every run of the entity's names.
  const idsOf = (e: LiveEntity) => {
    const names = e.names.map(nameKey);
    const runs = new Set(names.flatMap((_, i) => names.slice(i).map((_n, j) => names.slice(i, i + j + 1).join(" "))));
    return states.filter((s) => s.name !== "" && runs.has(s.name)).map((s) => s.id);
  };
  const all = exposed.map(idsOf);
  if (all.some((ids) => ids.length !== 1) || new Set(all.flat()).size !== exposed.length) return "unresolved";
  return { id: idsOf(entity)[0] as string };
}

/** The exposed devices as last read, for the router's synchronous claim. The tool never trusts it: it reads again. */
export class VacuumNames implements VacuumClaim {
  private entities: readonly LiveEntity[] = [];
  private triedAt = -Infinity;
  private pending: Promise<void> | undefined;

  constructor(
    private readonly read: () => Promise<readonly LiveEntity[]>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reads the names; a failed read keeps the last ones. Never rejects. */
  refresh(): Promise<void> {
    this.triedAt = this.now();
    this.pending ??= this.read()
      .then(
        (e) => this.set(e),
        () => void (this.triedAt = this.now() - VACUUM_NAMES_TTL_MS + RETRY_MS),
      )
      .finally(() => (this.pending = undefined));
    return this.pending;
  }

  set(entities: readonly LiveEntity[]): void {
    this.entities = entities;
    this.triedAt = this.now();
  }

  name(spoken: string): string | undefined {
    this.touch();
    return claimVacuumName(this.entities, spoken);
  }

  genericTaken(): boolean {
    this.touch();
    return genericNameTaken(this.entities);
  }

  private touch(): void {
    if (this.now() - this.triedAt >= VACUUM_NAMES_TTL_MS) void this.refresh();
  }
}

interface Prepared {
  op: VacuumOp;
  id: string;
  label: string;
}

const say = (text: string): LocalToolResult => ({ text, isError: true, user: { text, status: "error" } });

export function vacuumTool(o: { live: (signal?: AbortSignal) => Promise<readonly LiveEntity[]>; ha: VacuumHaOptions; names?: VacuumNames }): LocalTool {
  const ha = new VacuumHa(o.ha);
  const failed = (err: unknown): LocalToolResult => say(VACUUM_TEXT[err instanceof VacuumError ? err.failure : "unreachable"]);
  return {
    name: VACUUM_TOOL,
    description: DESCRIPTION,
    strict: true,
    shape: {
      op: z.enum(VACUUM_OPS).describe("start = temizliği başlat, stop = durdur / duraklat, return = bitir ve istasyona dön."),
      name: z.string().min(1).max(100).optional().describe("Süpürgenin adı; yalnız birden çok süpürge varsa."),
    },
    // Before the gate: a command that cannot run never becomes a card.
    async prepare(args, ctx) {
      let entities: readonly LiveEntity[];
      try {
        entities = await o.live(ctx.signal);
      } catch {
        return say(VACUUM_TEXT.unreachable);
      }
      o.names?.set(entities);
      const pick = pickVacuum(entities, args.name as string | undefined);
      if (pick.status === "none") return say(VACUUM_TEXT.none);
      // No user text: on tier 0 the model takes over and asks.
      if (pick.status !== "ok") {
        const list = externalText("home-assistant", pick.names.join(", "));
        return { text: `Komut gönderilmedi: hangi süpürge olduğu belli değil. Tahmin etme, kullanıcıya sor. Süpürgeler: ${list}`, isError: true };
      }
      const { entity } = pick;
      if (entity.state === "unavailable") return say(VACUUM_TEXT.offline);
      const op = args.op as VacuumOp;
      const label = entity.names[0] as string;
      try {
        const target = entityIdOf(entity, vacuumsOf(entities), await ha.states(ctx.signal));
        if (typeof target === "string") return say(VACUUM_TEXT[target]);
        return { plan: { summary: `${label} ${ASK[op]}`, data: { op, id: target.id, label } satisfies Prepared } };
      } catch (err) {
        return failed(err);
      }
    },
    async handler(_args, ctx) {
      const p = ctx.prepared as Prepared | undefined;
      if (!p || ctx.signal?.aborted || ctx.isCurrent?.() === false) return { text: "Komut gönderilmedi.", isError: true };
      try {
        await ha.run(p.op, p.id, ctx.signal);
      } catch (err) {
        return failed(err);
      }
      return {
        text: VACUUM_SENT_NOTE,
        isError: false,
        user: { text: VACUUM_TEXT.sent(p.label, p.op), status: "done" },
      };
    },
  };
}

/** The permission entry: code-fixed, behind the write gate. */
export function vacuumServiceDef(): ServiceDef {
  return {
    name: VACUUM_SERVICE,
    kind: "vacuum",
    enabled: true,
    permission: "confirm",
    tools: [{ pattern: VACUUM_TOOL, level: "write" }],
    confirmInputs: {},
    targetCheck: true,
  };
}

export interface VacuumServiceOptions {
  env: NodeJS.ProcessEnv;
  /** `GetLiveContext` over the Core's shared connection; throws when it cannot be read. */
  live: (signal: AbortSignal) => Promise<DirectToolResult>;
  authGate?: AuthGate;
  log: (level: "info" | "warn", message: string) => void;
  /** For tests. */
  fetch?: WeatherFetch;
  now?: () => number;
}

/** The gateway source, its permission entry and the router's names, or undefined (one log line) without a usable HA_URL and HA_CORE_TOKEN. */
export function vacuumService(o: VacuumServiceOptions): { source: GatewaySource; def: ServiceDef; names: VacuumNames } | undefined {
  const token = o.env.HA_CORE_TOKEN?.trim() ?? "";
  const baseUrl = weatherBaseUrl(o.env.HA_URL ?? "");
  if (token === "" || !baseUrl) {
    o.log("info", `[shadow-core] ${VACUUM_SERVICE} off: HA_URL or HA_CORE_TOKEN not usable`);
    return undefined;
  }
  const live = async (signal?: AbortSignal) => {
    const r = await o.live(signal ?? AbortSignal.timeout(TIMEOUT_MS));
    if (r.isError) throw new Error("live context error");
    return parseLiveContext(r.text);
  };
  const names = new VacuumNames(() => live(), o.now);
  const ha: VacuumHaOptions = { baseUrl, token, log: o.log, ...(o.authGate ? { authGate: o.authGate } : {}), ...(o.fetch ? { fetch: o.fetch } : {}) };
  return { source: { kind: "local", service: VACUUM_SERVICE, tools: [vacuumTool({ live, ha, names })] }, def: vacuumServiceDef(), names };
}

/**
 * Runs one tier-0 vacuum plan through `call` (the gateway's `call` with the turn's gate; never
 * throws). The tool's own text is the answer, a refusal by HA included; the model takes over only
 * when nothing was sent and the tool has no answer of its own (which vacuum?).
 */
export async function runVacuumDirectPlan(plan: DirectPlan, call: (args: Record<string, unknown>) => Promise<PcCallReport>): Promise<DirectOutcome> {
  const m = plan.messages;
  if (!plan.vacuum) return { kind: "fallback", reason: "vacuum_not_run" };
  const r = await call({ ...plan.vacuum });
  if (r.aborted) return { kind: "cancelled" };
  const user = userTextOf(r.result);
  if (user) return { kind: "reply", text: user.text, status: user.status };
  if (!r.gate) return { kind: "fallback", reason: "vacuum_not_run" };
  if (r.gate.behavior === "deny") {
    const why = r.gate.reason;
    if (why === "cancelled") return { kind: "cancelled" };
    const text = why === "read_only" ? m.read_only : why === "declined" || why === "timeout" ? m.declined : m.failed;
    return { kind: "reply", text, status: "denied" };
  }
  return { kind: "reply", text: m.failed, status: "error" };
}
