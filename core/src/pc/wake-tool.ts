/**
 * The `pc_wake` model tool (T65.1; docs/13 §2.2 "Bilgisayarı uyandır", §4.4
 * option C): the assistant wakes the PC through wake-svc (wake.ts).
 *
 * Its own built-in service `shadow-wake`, not part of `shadow-pc`: the PC
 * tools are hidden while the PC is `off` and their calls are cut off when the
 * agent channel goes, while waking is exactly for `off` and never uses the
 * channel. Level `write` (code-fixed, like the PC tools): no confirmation, as
 * waking only powers the PC on and wake-svc limits it; read-only mode denies
 * it like every write. No PC permission row (docs/11 D3 rows are for commands
 * the PC runs; this one runs on the Pi).
 *
 * Visibility and wording follow the PC state (docs/13 §2.2, P2):
 *
 * | state        | tool    | description tells the model                         |
 * |--------------|---------|-----------------------------------------------------|
 * | `off`        | shown   | the PC is off: offer waking when a PC request comes |
 * | `dev`        | shown   | development mode: do not offer; run only on an explicit request |
 * | `no_session` | hidden  | (the PC is on)                                       |
 * | `full`       | hidden  | (the PC is on)                                       |
 *
 * The description is a getter so a listing always reads the current state's
 * text; a state change announces `shadow-wake` again (`wakeToolAvailability`),
 * so a live session lists it anew before its next turn (the same mechanism as
 * the PC tools, T13.2).
 *
 * The service also carries the read-only `pc_status` (T68.1, pc/status-tool.ts):
 * it too must work while the PC is `off`, and the table above is only for
 * `pc_wake` — `pc_status` is shown in every state.
 *
 * Before sending, the handler checks the agent channel (T68.3) as `pc_status`
 * does: connected (`no_session` / `full`, a call racing the change) or `dev`
 * with the agent still there (closing on the switch) means the PC is on, so it
 * answers "zaten açık" and asks wake-svc nothing. In `dev` without the agent
 * (or without `status` to read it) it cannot tell, so it sends as before.
 *
 * Every handler answer also carries a Turkish user text (`LocalToolResult.user`,
 * kept off the model's result by the gateway) for the tier-0 rule `pc-wake`
 * ("bilgisayarı aç", T36.1, pc/direct.ts).
 */
import type { GatewaySource, LocalTool, LocalToolResult, ToolAvailability } from "../mcp-gateway.js";
import type { PcStateName, PcStateTracker } from "../pc-state.js";
import type { ServiceDef } from "../services.js";
import { wakeMessage, type WakeResult } from "../wake.js";
import { PC_STATUS_TOOL, pcConnected, pcStatusTool, type PcStatusToolOptions } from "./status-tool.js";

/** The reserved name of the wake tool service (services.ts RESERVED_SERVICE_NAMES). */
export const WAKE_SERVICE = "shadow-wake";
export const WAKE_TOOL = "pc_wake";

/** What the tool needs of the wake client (`WakeClient.wake`). */
export interface WakeRequester {
  wake(caller: string): Promise<WakeResult>;
}

const NOT_HA =
  "Bilgisayarı uyandırmak ya da açmak için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı " +
  "(HassTurnOn vb.) bunun için asla kullanma.";

const BASE =
  "Kullanıcının Windows bilgisayarını uzaktan uyandırır (Wake-on-LAN ile açar). 'Bilgisayarı uyandır', 'bilgisayarı aç', " +
  "'PC'yi aç' için. Sonucu ve bekleme süresini kullanıcıya söyle; aynı istek için tekrar çağırma.";

/** The description per state (the tool is hidden in `no_session` / `full`). */
export function wakeToolDescription(state: PcStateName): string {
  const hint =
    state === "dev"
      ? "Bilgisayar şu an geliştirme kipinde (büyük olasılıkla açık): uyandırmayı kendiliğinden önerme; " +
        "yalnız kullanıcı açıkça bilgisayarı uyandırmanı ya da açmanı isterse kullan."
      : "Bilgisayar şu an kapalı: kullanıcı bilgisayarla ilgili bir şey isterse (kilitle, uyut, uygulama aç vb.) " +
        "bunun şu an yapılamayacağını söyle ve bilgisayarı uyandırmayı öner; kullanıcı isterse ya da açıkça uyandırmanı " +
        "isterse bu aracı kullan.";
  return `${BASE} ${hint} ${NOT_HA}`;
}

/** Texts for the model (the Turkish part is for the user). */
export const WAKE_TOOL_TEXT = {
  /** Refusal while the PC is on (the tool is hidden then; this is for a call that races the change). */
  alreadyOn: "Bilgisayar zaten açık; uyandırmaya gerek yok. Tell the user; do not retry.",
  /** The handler's answer while the agent channel is up (T68.3): not an error, nothing was sent. */
  agentConnected:
    "Bilgisayar zaten açık (Shadow ajanı bağlı); uyandırma isteği gönderilmedi. Tell the user; do not retry.",
  tail: "Tell the user this; do not call the tool again for the same request and do not use another tool instead.",
} as const;

/** Texts for the user (tier 0, T36.1). */
export const WAKE_USER_TEXT = {
  /** The PC is on (the agent channel is up, or the tool is hidden in this state): nothing was sent. */
  alreadyOn: "Bilgisayar zaten açık.",
} as const;

/** The tool text of one wake result. `sent` and `rate_limited` are not errors (a wake is under way). */
export function wakeToolText(r: WakeResult): LocalToolResult {
  const isError = r.result !== "sent" && r.result !== "rate_limited";
  return { text: `${wakeMessage(r)} ${WAKE_TOOL_TEXT.tail}`, isError, user: { text: wakeMessage(r), status: isError ? "error" : "done" } };
}

/** Whether `pc_wake` is offered in `state` (table above). */
export function wakeToolVisible(state: PcStateName): boolean {
  return state === "off" || state === "dev";
}

export interface WakeToolOptions {
  wake: WakeRequester;
  /** The PC state, read when the tool is listed (description) and called. */
  state: () => PcStateName;
  /** With it the service also lists `pc_status` (T68.1). */
  status?: PcStatusToolOptions;
}

/**
 * Whether the agent channel is up right now (T68.3), like `pc_status` reads it:
 * a connected state, or `dev` while the agent is still there before the channel
 * closes. Unsure (no `status`, or `dev` without the agent) is "no": send as before.
 */
function agentConnected(o: WakeToolOptions): boolean {
  const state = o.state();
  if (pcConnected(state)) return true;
  return state === "dev" && o.status !== undefined && o.status.agent() !== null;
}

export function wakeTool(o: WakeToolOptions): LocalTool {
  return {
    name: WAKE_TOOL,
    get description() {
      return wakeToolDescription(o.state());
    },
    shape: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    async handler() {
      if (agentConnected(o)) return { text: WAKE_TOOL_TEXT.agentConnected, isError: false, user: { text: WAKE_USER_TEXT.alreadyOn, status: "done" } };
      return wakeToolText(await o.wake.wake("tool"));
    },
  };
}

/** The permission entry: code-fixed `pc_wake` write, `pc_status` read; an unknown name falls to `confirm`. */
export function wakeServiceDef(): ServiceDef {
  return {
    name: WAKE_SERVICE,
    kind: "pc",
    enabled: true,
    permission: "confirm",
    tools: [
      { pattern: WAKE_TOOL, level: "write" },
      { pattern: PC_STATUS_TOOL, level: "read" },
    ],
    confirmInputs: {},
  };
}

/** The built-in `shadow-wake` gateway source and its permission entry (index.ts adds both when /agent is configured). */
export function wakeService(o: WakeToolOptions): { source: GatewaySource; def: ServiceDef } {
  const tools = [wakeTool(o), ...(o.status ? [pcStatusTool(o.status)] : [])];
  return { source: { kind: "local", service: WAKE_SERVICE, tools }, def: wakeServiceDef() };
}

/**
 * Availability of `pc_wake`: hidden and refused while the PC is on, and
 * announced on every change of the state name (visibility or wording may
 * change). Never interrupted: a wake does not depend on the agent channel.
 * Other tools of the service (`pc_status`) are always available.
 */
export function wakeToolAvailability(tracker: Pick<PcStateTracker, "state" | "subscribe">): ToolAvailability {
  return {
    unavailable(service, tool) {
      if (service !== WAKE_SERVICE || tool !== WAKE_TOOL) return null;
      return wakeToolVisible(tracker.state) ? null : WAKE_TOOL_TEXT.alreadyOn;
    },
    subscribe(listener) {
      let last = tracker.state;
      return tracker.subscribe((snap) => {
        if (snap.state === last) return;
        last = snap.state;
        listener(WAKE_SERVICE);
      });
    },
    interruptions() {
      return undefined;
    },
  };
}
