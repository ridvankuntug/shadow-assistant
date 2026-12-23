/**
 * The model kind of a scheduled job (docs/19 "Model jobs"): one read-only turn that can use only the
 * job's own tools. No built-in job is of this kind.
 *
 * - Every other tool is denied, also the ones that are `read` elsewhere (`read_note`, `memory_list`).
 * - No memory entries, router rules, notes or PC context: `turnDeps` names what the turn gets.
 * - At the usage limit, or with the day's threshold reached, the job is skipped: never queued.
 */
import { isGlob } from "../glob.js";
import { runReadOnlyTurn, type ReadOnlyTurnDeps, type ReadOnlyTurnResult } from "../read-only-turn.js";
import type { UsageRecord } from "../router.js";
import type { ServiceDef } from "../services.js";
import { jobReadCheck } from "./reader.js";
import { JobFailure, type ModelJobDef } from "./types.js";

export const MODEL_JOB_NOTE =
  "(Sistem notu: Bu bir zamanlanmış iş, isteği Core gönderiyor. Yalnız bu işin bilgi veren araçları açık; hiçbir işlem yapamazsın. Yanıtın bildirim kartında görünecek: kısa ve düz yaz. Kullanıcı şu an karşında değil, soru sorma.)";

export interface ModelJobDeps extends Pick<ReadOnlyTurnDeps, "agent" | "stt" | "tts" | "log" | "logger" | "modelLogin" | "isLimitText"> {
  services: readonly ServiceDef[];
  model: string;
  onUsage?: (usage: UsageRecord) => void;
  /** False while the daily usage threshold is reached (usage-budget.ts `tier3Open`). */
  open?: () => boolean;
}

/** Not a possible DEVICE_TOKEN_<NAME> name. */
export const jobDevice = (id: string): string => `job#${id}`;

/** The job's tools as the only rules of their services. Throws when one is not a plain `read` tool in the Core's own rules. */
export function modelJobServices(tools: ModelJobDef["tools"], services: readonly ServiceDef[]): ServiceDef[] {
  const check = jobReadCheck(services);
  for (const t of tools) if (isGlob(t.tool) || check({ ...t, args: {} }) !== undefined) throw new JobFailure("İşin araçları kullanılamıyor.");
  return services
    .filter((s) => tools.some((t) => t.service === s.name))
    .map((s) => ({
      ...s,
      permission: "confirm",
      tools: tools.filter((t) => t.service === s.name).map((t) => ({ pattern: t.tool, level: "read" })),
    }));
}

export async function runModelJob(deps: ModelJobDeps, def: Pick<ModelJobDef, "id" | "prompt" | "tools">, signal: AbortSignal): Promise<ReadOnlyTurnResult> {
  if (deps.open?.() === false) return { kind: "usage_limit" };
  const { agent, stt, tts, log, logger, modelLogin, isLimitText, onUsage } = deps;
  const turnDeps: ReadOnlyTurnDeps = {
    agent,
    stt,
    tts,
    log,
    logger,
    isLimitText,
    ...(modelLogin ? { modelLogin } : {}),
    // Straight to the model: a router rule could answer the prompt from another tool or on tier 3.
    router: { route: () => ({ model: deps.model, tier: 2 }), ...(onUsage ? { onUsage } : {}) },
  };
  const services = modelJobServices(def.tools, deps.services);
  return runReadOnlyTurn(turnDeps, { device: jobDevice(def.id), client: "core-job", text: def.prompt, note: MODEL_JOB_NOTE, services }, signal);
}
