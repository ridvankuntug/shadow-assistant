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
 * After a `sent` (T68.3, second half) the handler waits for the agent channel
 * to come up on this Core (`subscribe`: the state turns `no_session` / `full`),
 * at most `WAKE_CONNECT_WAIT_MS` (~2 min), and answers "açıldı" as soon as it
 * does, or "istek gitti, henüz bağlanmadı" when the wait ends without it. The
 * wait is kept inside the call (no separate notice later) so the model's turn
 * and tier 0 tell the outcome in their one answer; it stops early when the
 * call is cancelled or its turn ends (the plain "gönderildi" text then), and
 * `WAKE_WAIT_MARGIN_MS` before the call's time limits (`LocalCallContext.timeLeftMs`:
 * the SDK's per-call limit and the model turn's own, CORE_TURN_TIMEOUT_MS) so
 * the model still has time to answer; a model call thus waits less than ~2 min,
 * tier 0 (no limit) the full wait. Any other result, and a
 * service built without `subscribe`, answers at once as before. A PC that
 * boots into development mode connects to the development Core, not this
 * one, so it ends as "henüz bağlanmadı".
 *
 * A lost socket alone does not stop the wait: the turn goes on without it and
 * its own answer tells the outcome (T79.3, docs/02 §Turn handover). What stops
 * it is the user's "Durdur" and the 120 s limit of a turn without a socket (the
 * session then raises no failure notice of its own); the SDK records the cut
 * call as "rejected" (T78.1, seen live). With `notify` the
 * wait then goes on detached from the call, until the same ~2 min from the
 * `sent` are over, and its outcome ("açıldı" / "henüz bağlanmadı") is raised
 * once to the home inbox (`WAKE_NOTIFICATION`, keyed: a later wake replaces
 * it), which the reconnected app shows. The call itself still answers at once
 * (a closing session waits for its turn). Nothing else runs: no retry, no
 * second wake, no gate; only the read of the PC state. At shutdown the session's
 * failure notice covers its open call instead, so that call alone (`reported`)
 * raises nothing.
 *
 * Every handler answer also carries a Turkish user text (`LocalToolResult.user`,
 * kept off the model's result by the gateway) for the tier-0 rule `pc-wake`
 * ("bilgisayarı aç", T36.1, pc/direct.ts).
 */
import type { GatewaySource, LocalCallContext, LocalTool, LocalToolResult, ToolAvailability } from "../mcp-gateway.js";
import type { PcStateName, PcStateTracker } from "../pc-state.js";
import type { ServiceDef } from "../services.js";
import { waitText, wakeMessage, WAKE_BOOT_WAIT_S, type WakeResult } from "../wake.js";
import { PC_STATUS_TOOL, pcConnected, pcStatusTool, type PcStatusToolOptions } from "./status-tool.js";

/** The reserved name of the wake tool service (services.ts RESERVED_SERVICE_NAMES). */
export const WAKE_SERVICE = "shadow-wake";
export const WAKE_TOOL = "pc_wake";

/** How long `pc_wake` waits for the agent channel after a `sent` (T68.3): the one place of this limit. */
export const WAKE_CONNECT_WAIT_MS = 120_000;
/** Ends the wait this long before the call's time limit, so the model can still answer before the turn ends. */
export const WAKE_WAIT_MARGIN_MS = 15_000;
/** How often the wait checks that its turn is still the running one (an ended turn does not always abort the call). */
export const WAKE_TURN_CHECK_MS = 1_000;

/** The inbox item a wait cut off by a cancel ends in (T78.1, header): one keyed item, raised again as unread. */
export const WAKE_NOTIFICATION = { source: "pc-wake", key: "wake", title: "Bilgisayarı uyandırma" } as const;

/** What a detached wait raises (`NotificationCenter.raise`'s input, the part it uses). */
export interface WakeNotice {
  source: string;
  key: string;
  title: string;
  body: string;
  renotify: true;
}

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
  /** After a `sent`, the agent channel came up within the wait (T68.3). */
  connected: "Bilgisayar açıldı.",
  /** After a `sent`, the wait ended without the agent channel (T68.3); `waitS`: the usual boot time. */
  notYet: (waitS: number) =>
    `Uyandırma isteği gönderildi ama bilgisayar henüz bağlanmadı. Açılması biraz daha sürebilir (en fazla yaklaşık ${waitText(waitS)}); ` +
    "açılmazsa uyanmamış olabilir.",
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
  /** The PC state's changes (`PcStateTracker.subscribe`); with it a `sent` waits for the agent channel (T68.3, header). */
  subscribe?: PcStateTracker["subscribe"];
  /** The wait's limit (ms); default `WAKE_CONNECT_WAIT_MS`. For tests. */
  connectWaitMs?: number;
  /**
   * With it a wait stopped by a cancel or an ended turn goes on detached and raises its outcome
   * to the inbox (T78.1, header). Its errors are swallowed (logged by `log`).
   */
  notify?: (notice: WakeNotice) => Promise<unknown>;
  /** Whether a failure notice already covers the call with this tool use id (T79.3, shutdown): its outcome is not raised. */
  reported?: (toolUseId: string) => boolean;
  /** Warnings of the detached wait (no texts of the user, no addresses). */
  log?: (message: string) => void;
  /** Clock for the detached wait's remaining time; default `Date.now`. For tests. */
  now?: () => number;
}

/**
 * Waits until the state is a connected one (`pcConnected`), at most `limitMs`, or until the call
 * is cancelled / its turn ends. "connected" also when it already is; "stopped" for a cancel or an
 * ended turn; "timeout" otherwise. Never throws; leaves no timer or listener behind.
 */
function waitConnected(
  o: Required<Pick<WakeToolOptions, "subscribe">> & Pick<WakeToolOptions, "state">,
  limitMs: number,
  ctx: LocalCallContext | undefined,
): Promise<"connected" | "timeout" | "stopped"> {
  if (pcConnected(o.state())) return Promise.resolve("connected");
  const signal = ctx?.signal;
  if (signal?.aborted || ctx?.isCurrent?.() === false) return Promise.resolve("stopped");
  return new Promise((resolve) => {
    // Every `end` comes later (a timer, an event, a state change), so all three are set by then.
    const end = (r: "connected" | "timeout" | "stopped") => {
      clearTimeout(timer);
      clearInterval(check);
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
      resolve(r);
    };
    const onAbort = () => end("stopped");
    const timer = setTimeout(() => end(ctx?.isCurrent?.() === false ? "stopped" : "timeout"), limitMs);
    // A detached wait (no call, T78.1) never holds the process open at shutdown.
    if (!ctx) timer.unref?.();
    const check = ctx?.isCurrent ? setInterval(() => ctx.isCurrent?.() === false && end("stopped"), WAKE_TURN_CHECK_MS) : undefined;
    signal?.addEventListener("abort", onAbort, { once: true });
    const unsubscribe = o.subscribe((snap) => {
      // An ended turn first: its caller no longer reads the answer, whatever the PC did.
      if (ctx?.isCurrent?.() === false) end("stopped");
      else if (pcConnected(snap.state)) end("connected");
    });
  });
}

/** The answer after a `sent` once the wait is over (T68.3). */
function wakeWaitText(r: WakeResult, outcome: "connected" | "timeout"): LocalToolResult {
  const user = outcome === "connected" ? WAKE_USER_TEXT.connected : WAKE_USER_TEXT.notYet(r.waitS ?? WAKE_BOOT_WAIT_S);
  const model = outcome === "connected" ? "Uyandırma isteği gönderildi ve bilgisayar açıldı (Shadow ajanı bağlandı)." : user;
  return { text: `${model} ${WAKE_TOOL_TEXT.tail}`, isError: false, user: { text: user, status: "done" } };
}

/**
 * The detached rest of a stopped wait (T78.1, header): waits up to `restMs` more (no call, no turn
 * to stop it) and raises the outcome once. Never throws.
 */
async function notifyLater(
  o: WakeToolOptions,
  subscribe: NonNullable<WakeToolOptions["subscribe"]>,
  r: WakeResult,
  restMs: number,
  notify: NonNullable<WakeToolOptions["notify"]>,
  toolUseId: string | undefined,
): Promise<void> {
  try {
    const outcome = await waitConnected({ subscribe, state: o.state }, restMs, undefined);
    if (outcome === "stopped") return; // not reachable without a call context; kept for the type
    if (toolUseId !== undefined && o.reported?.(toolUseId)) return;
    const body = wakeWaitText(r, outcome).user?.text ?? "";
    await notify({ ...WAKE_NOTIFICATION, body, renotify: true });
  } catch (err) {
    o.log?.(`[shadow-core] wake (tool): outcome notice failed: ${(err as Error)?.name ?? "error"}`);
  }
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
    async handler(_args, ctx) {
      if (agentConnected(o)) return { text: WAKE_TOOL_TEXT.agentConnected, isError: false, user: { text: WAKE_USER_TEXT.alreadyOn, status: "done" } };
      const r = await o.wake.wake("tool");
      if (r.result !== "sent" || !o.subscribe) return wakeToolText(r);
      // T68.3: wait for the agent channel, ended before the call's time limits (SDK call, model turn; header).
      const now = o.now ?? Date.now;
      const sentAt = now();
      const full = o.connectWaitMs ?? WAKE_CONNECT_WAIT_MS;
      const left = ctx?.timeLeftMs ? ctx.timeLeftMs() - WAKE_WAIT_MARGIN_MS : Infinity;
      const limit = Math.min(full, left);
      if (limit <= 0) return wakeToolText(r);
      const outcome = await waitConnected({ subscribe: o.subscribe, state: o.state }, limit, ctx);
      if (outcome !== "stopped") return wakeWaitText(r, outcome);
      // T78.1: nobody reads this answer any more (cancelled / turn over); tell the outcome through the inbox.
      if (o.notify) void notifyLater(o, o.subscribe, r, Math.max(0, full - (now() - sentAt)), o.notify, ctx?.toolUseID);
      return wakeToolText(r);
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
