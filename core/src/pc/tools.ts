/**
 * The `shadow-pc` model tools on the agent channel (vault plan T62.1; docs/11 D2,
 * docs/13 §1.7, §2.2).
 *
 * Only the actions the PC side runs today get a tool: the three power actions
 * (run by the Windows service, also without a signed-in user) and `pc_lock`
 * (run by the tray; without one the service answers itself). Every other docs/11
 * D2 action is answered `unsupported` by the tray until Group F (T30-T37), so it
 * has no tool here: the model cannot offer what the PC cannot do.
 *
 * | Tool          | Level (code, not services.yaml) | Permission row (docs/11 D3) |
 * |---------------|---------------------------------|-----------------------------|
 * | `pc_lock`     | write                           | `lock · system:lock`        |
 * | `pc_sleep`    | confirm (Q1: asks every time)   | `sleep · system:sleep`      |
 * | `pc_shutdown` | confirm                         | `shutdown · system:shutdown`|
 * | `pc_restart`  | confirm                         | `restart · system:restart`  |
 *
 * One call (docs/11 D4, the parts that exist today):
 * 1. Gateway: arguments (none), then the PC state (`tool-availability.ts`, T13.2:
 *    hidden and refused while `off` / `dev`, desktop tools also in `no_session`).
 *    No row is added for a PC that could not have run the command.
 * 2. `prepare`: the permission row. Missing or off: `recordRefusal()` (the row is
 *    created **off**, or its counter bumped), "bu komut izinli değil", and the
 *    call ends **without** a confirmation (decision 2: a refusal is terminal; a
 *    "shall I?" card would let a voice "evet" bypass the switch). Store
 *    unavailable: refused, nothing written.
 * 3. The Core's gate (`Session.gate`): `write` runs, `confirm` asks (button or
 *    voice), read-only mode denies both.
 * 4. Handler: the row is looked up again (it may have been switched off during
 *    the confirmation), then one `pc_request` (`op:"run"`, the tool name as the
 *    action, no target, no params) through `AgentChannel.request()`; its code
 *    becomes the tool text below. Nothing is retried.
 *
 * The model only ever reads the permission list through `PcPermissionView`
 * (lookup + recordRefusal); it has no way to switch a row (docs/11 D3).
 *
 * Texts: Turkish for what the user hears, English for the instructions to the
 * model. Every refusal and failure tells the model not to use a Home Assistant
 * device instead: the live HA has a device named "Bilgisayar", and switching it
 * off is not putting the PC to sleep (T14.8 finding 1).
 */
import type { PcRequest, PcResponse, PcResponseCode } from "../agent-channel.js";
import type { ServiceDef } from "../services.js";
import type { PcAction, PcPermissionView, PcTargetRef } from "./permissions.js";
import type { GatewaySource, LocalTool } from "../mcp-gateway.js";
import { PC_LOCK_TOOL, PC_SERVICE, PC_TOOL_MESSAGES } from "./tool-availability.js";

/** What the tools need of the agent channel (`AgentChannel.request`). */
export interface PcCommandChannel {
  request(req: PcRequest): Promise<PcResponse>;
}

export interface PcToolsOptions {
  /**
   * The agent channel, read at call time (index.ts builds it after the gateway). Undefined: the
   * endpoint is off; the PC state then stays `off` and the tools are hidden anyway.
   */
  channel: () => PcCommandChannel | undefined;
  /** The permission list, lookup and recordRefusal only (docs/11 D3 "Structural separation"). */
  permissions: PcPermissionView;
  /** One short Core-log line per call: tool, decision, code. Never arguments or texts. */
  log?: (level: "info" | "warn", msg: string) => void;
}

type PcToolName = "pc_lock" | "pc_sleep" | "pc_shutdown" | "pc_restart";

interface PcToolSpec {
  name: PcToolName;
  action: Extract<PcAction, "lock" | "sleep" | "shutdown" | "restart">;
  /** The row label on the "İzinler" page. */
  label: string;
  level: "write" | "confirm";
  description: string;
  /** User-facing text of a `done` answer. */
  done: string;
  annotations: Record<string, unknown>;
}

/** Shared tail of every tool description: which requests belong here and not to Home Assistant. */
const NOT_HA =
  "Bilgisayar, PC ya da masaüstü bilgisayar için yalnız bu aracı kullan; Home Assistant'taki 'Bilgisayar' adlı cihazı " +
  "(HassTurnOff, HassTurnOn vb.) bunun için asla kullanma, o bu işi yapmaz.";

const POWER_NOTE = "Sistem önce kullanıcıdan onay alır. Shadow çalışmaya devam eder; yalnız bilgisayar kapanır.";

export const PC_TOOL_SPECS: readonly PcToolSpec[] = [
  {
    name: "pc_lock",
    action: "lock",
    label: "Ekranı kilitle",
    level: "write",
    description:
      "Kullanıcının Windows bilgisayarının ekranını kilitler (oturum açık kalır). 'Bilgisayarı kilitle', 'ekranı kilitle', " +
      `'PC'yi kilitle' için. Zaten kilitliyse bir şey yapmaz. ${NOT_HA}`,
    done: "Bilgisayar kilitlendi.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "pc_sleep",
    action: "sleep",
    label: "Bilgisayarı uyut",
    level: "confirm",
    description:
      "Kullanıcının Windows bilgisayarını uyku moduna alır. 'Bilgisayarı uyut', 'PC'yi uykuya al', 'bilgisayarı uyku moduna al' için. " +
      `${POWER_NOTE} ${NOT_HA}`,
    done: "Bilgisayar birkaç saniye içinde uyku moduna geçiyor.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "pc_shutdown",
    action: "shutdown",
    label: "Bilgisayarı kapat",
    level: "confirm",
    description:
      "Kullanıcının Windows bilgisayarını kapatır. 'Bilgisayarı kapat', 'PC'yi kapat' için. " + `${POWER_NOTE} ${NOT_HA}`,
    done: "Bilgisayar birkaç saniye içinde kapanıyor.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
  {
    name: "pc_restart",
    action: "restart",
    label: "Bilgisayarı yeniden başlat",
    level: "confirm",
    description:
      "Kullanıcının Windows bilgisayarını yeniden başlatır. 'Bilgisayarı yeniden başlat', 'PC'yi resetle' için. " + `${POWER_NOTE} ${NOT_HA}`,
    done: "Bilgisayar birkaç saniye içinde yeniden başlıyor.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
];

/** Appended to every refusal and failure so the model does not reach for the HA device instead. */
const NO_FALLBACK = "Tell the user exactly this; do not retry and do not use a Home Assistant device or another tool instead.";

/** Texts for the model (Turkish part for the user). */
export const PC_TOOLS_TEXT = {
  notAllowed: (rowAdded: boolean) =>
    `The user's PC permission list does not allow this.${rowAdded ? " A switched-off row was added." : ""} ` +
    `Tell the user 'bu komut izinli değil'. Do not retry and do not try another tool for the same goal.`,
  listUnavailable: `Bilgisayar izin listesi kullanılamıyor; bilgisayar komutları şu an çalışmıyor. ${NO_FALLBACK}`,
  noChannel: `Bilgisayar kapalı. ${NO_FALLBACK}`,
  alreadyLocked: "Bilgisayar zaten kilitliydi; bir şey yapılmadı.",
  /** Per PC answer code; `done` comes from the tool's spec. */
  codes: {
    no_session: `Bilgisayarda oturum açık değil; bu komut şu an çalışmıyor. ${NO_FALLBACK}`,
    locked: `Bilgisayar kilitli; komut çalıştırılmadı. ${NO_FALLBACK}`,
    unsupported: `Bilgisayar bu komutu henüz desteklemiyor. ${NO_FALLBACK}`,
    rejected: `Bilgisayar komutu kabul etmedi; hiçbir şey yapılmadı. ${NO_FALLBACK}`,
    not_found: `Bilgisayar komutu yerine getiremedi. ${NO_FALLBACK}`,
    failed: `Bilgisayar komutu yerine getiremedi. ${NO_FALLBACK}`,
    interrupted: PC_TOOL_MESSAGES.interrupted,
    timeout: `Bilgisayar zamanında yanıt vermedi; komutun yapılıp yapılmadığı bilinmiyor. ${NO_FALLBACK}`,
  } satisfies Record<Exclude<PcResponseCode, "done" | "already_locked">, string>,
} as const;

function rowRef(spec: PcToolSpec): PcTargetRef {
  return { action: spec.action, kind: "system", id: spec.action, label: spec.label };
}

/** The tool text for one `pc_response` (or the channel's own `interrupted` / `timeout`). */
export function pcResponseText(spec: PcToolSpec, r: PcResponse): { text: string; isError: boolean } {
  if (r.code === "done" && r.ok) return { text: spec.done, isError: false };
  if (r.code === "already_locked" && r.ok && spec.name === PC_LOCK_TOOL) return { text: PC_TOOLS_TEXT.alreadyLocked, isError: false };
  // An inconsistent answer (ok:false with done, or already_locked for a power action) is not a success.
  if (r.code === "done" || r.code === "already_locked") return { text: PC_TOOLS_TEXT.codes.failed, isError: true };
  return { text: PC_TOOLS_TEXT.codes[r.code], isError: true };
}

/** The `shadow-pc` tools of the table above. */
export function pcTools(o: PcToolsOptions): LocalTool[] {
  const log = (level: "info" | "warn", msg: string) => o.log?.(level, `[shadow-core] pc tool ${msg}`);
  return PC_TOOL_SPECS.map((spec): LocalTool => {
    const ref = rowRef(spec);
    return {
      name: spec.name,
      description: spec.description,
      shape: {},
      annotations: spec.annotations,
      async prepare() {
        const row = o.permissions.lookup(ref);
        if (row.state === "on") return undefined;
        if (row.state === "unavailable" || row.state === "invalid") {
          log("warn", `${spec.name}: refused, permission list ${row.state}`);
          return { text: PC_TOOLS_TEXT.listUnavailable, isError: true };
        }
        const rec = await o.permissions.recordRefusal(ref);
        log("info", `${spec.name}: not allowed (row ${row.rowId} ${row.state}${rec.ok ? "" : `, not recorded: ${rec.reason}`})`);
        return { text: PC_TOOLS_TEXT.notAllowed(rec.ok), isError: true };
      },
      async handler() {
        // docs/11 D4 re-check: the switch may have been turned off while the confirmation was open.
        const row = o.permissions.lookup(ref);
        if (row.state !== "on") {
          log("info", `${spec.name}: not allowed after the confirmation (row ${row.state})`);
          return row.state === "unavailable" || row.state === "invalid"
            ? { text: PC_TOOLS_TEXT.listUnavailable, isError: true }
            : { text: PC_TOOLS_TEXT.notAllowed(false), isError: true };
        }
        const channel = o.channel();
        if (!channel) {
          log("warn", `${spec.name}: no agent channel`);
          return { text: PC_TOOLS_TEXT.noChannel, isError: true };
        }
        const r = await channel.request({ op: "run", action: spec.name });
        log(r.ok ? "info" : "warn", `${spec.name}: ${r.requestId} -> ${r.ok ? "ok" : "not ok"} ${r.code}`);
        return pcResponseText(spec, r);
      },
    };
  });
}

/**
 * The permission entry of the built-in `shadow-pc` service: levels fixed in code
 * (docs/11 D2); an unknown tool name falls to `confirm`. services.yaml cannot
 * declare the name (services.ts RESERVED_SERVICE_NAMES).
 */
export function pcServiceDef(): ServiceDef {
  return {
    name: PC_SERVICE,
    kind: "pc",
    enabled: true,
    permission: "confirm",
    tools: PC_TOOL_SPECS.map((s) => ({ pattern: s.name, level: s.level })),
    confirmInputs: {},
  };
}

/** The built-in `shadow-pc` gateway source and its permission entry (index.ts adds both when /agent is configured). */
export function pcService(o: PcToolsOptions): { source: GatewaySource; def: ServiceDef } {
  return { source: { kind: "local", service: PC_SERVICE, tools: pcTools(o) }, def: pcServiceDef() };
}
