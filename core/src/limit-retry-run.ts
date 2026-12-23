/**
 * The one later run of a request that waited for the usage limit (T73.2, limit-retry.ts):
 * a read-only turn (read-only-turn.ts), so an old command never changes anything in the home
 * or on the PC. The PC and wake services are not loaded at all: a PC tool records a refused
 * target (permission row, action log) before it reaches the gate. Its log belongs to no real
 * device (`delayedDevice`), so memory extraction and the compaction summary do not read the
 * old request as the newest thing the user said. A second limit ends it.
 */
import { DELAYED_SUFFIX, type LimitRetryRequest } from "./limit-retry.js";
import { PC_SERVICE } from "./pc/tool-availability.js";
import { WAKE_SERVICE } from "./pc/wake-tool.js";
import { runReadOnlyTurn, type ReadOnlyTurnDeps } from "./read-only-turn.js";
import type { ServiceDef } from "./services.js";

/** Told to the model with the request; the gate enforces the read-only part. */
export const DELAYED_REQUEST_NOTE =
  "(Sistem notu: Kullanım limiti dolduğu için bu istek şimdi, sorulduktan epey sonra çalışıyor. Yalnız bilgi veren araçlar açık; hiçbir işlem yapamazsın. İstek bir işlemse yapmadığını ve yeniden istemesi gerektiğini söyle. Önceki konuşmayı görmüyorsun; istek ona bağlıysa bunu kısaca söyle. Kullanıcı şu an karşında değil, soru sorma.)";

export type DelayedRunDeps = ReadOnlyTurnDeps & { services: readonly ServiceDef[] };

/** Not a possible DEVICE_TOKEN_<NAME> name, so no device's records are mixed with it. */
export const delayedDevice = (device: string): string => `${device}${DELAYED_SUFFIX}`;

/** Whether the run gave an answer that is now in the conversation history; its text goes nowhere else (T82.1). */
export async function runDelayedRequest(deps: DelayedRunDeps, req: LimitRetryRequest, signal: AbortSignal): Promise<boolean> {
  const { services, ...shared } = deps;
  const r = await runReadOnlyTurn(
    shared,
    {
      device: delayedDevice(req.device),
      client: "core-delayed",
      text: req.text,
      note: DELAYED_REQUEST_NOTE,
      services: services.filter((s) => s.name !== PC_SERVICE && s.name !== WAKE_SERVICE),
    },
    signal,
  );
  return r.kind === "answer" && r.logged;
}
