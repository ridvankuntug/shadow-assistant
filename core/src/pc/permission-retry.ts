/**
 * "İzin verdim" after a refused PC command (T87, docs/11 "T87"): the refused call is run once more,
 * without a model.
 *
 * The PC flow reports a call it refused because its permission row is off (`ToolCallOrigin.pcRefused`)
 * to the turn it belongs to; the session keeps the one of its last turn (`PcRetry`). When the user's
 * next words say that the permission was given, the session runs exactly that call again through the same
 * flow and gate: the row is looked up again, a `confirm` action asks again, and the call must resolve
 * to the refused row (`expectRowId`). Nothing here allows anything.
 *
 * Kept in memory only, per session (so per device). Dropped by any other words of the user, after
 * PC_RETRY_WINDOW_MS, and by the retry itself: after it the same words get a fixed answer, not a second run.
 * A retry that never reached the gate (cancelled first, the PC off) was none: the refusal stays, its window unchanged.
 * Words spoken before the refusal (transcribed meanwhile) are not about it. A refused call that ran later in the
 * same turn is no refusal any more (`settleRefused`).
 * A turn that was refused for several targets keeps none; the model has them in its conversation.
 *
 * **The buttons (T93, docs/11 "T93").** With the kept refusal the session offers "Bir kez izin ver" and "Her
 * zaman izin ver" on the refused answer, to a device that may switch permissions. The offer lives at most as
 * long as the kept refusal: whatever drops or replaces that closes it too. Only the frame `pc_permission_grant`
 * uses it, never words.
 */
import type { PcRefusedCall } from "../model-provider.js";
import { cleanTurkish, fold } from "../turkish.js";

/** From the end of the refused turn to the user's words: time to open the "İzinler" page and flip the switch. */
export const PC_RETRY_WINDOW_MS = 5 * 60_000;
/** The route rule id of such a turn (logs, usage). */
export const PC_RETRY_RULE = "pc-permission-retry";

export const PC_RETRY_TEXT = {
  /** The row is still off. `label` is the row's name on the "İzinler" page; `buttons`: the T93 buttons come under this answer. */
  stillOff: (label: string, buttons: boolean) =>
    `${label} izni hâlâ kapalı görünüyor; komutu çalıştırmadım. ${buttons ? "Aşağıdaki düğmelerden izin verebilirsin." : "İzinler sayfasından açınca tekrar söyle."}`,
  /** Said again after the retry. */
  already: "O komutu az önce yeniden denedim. Bir daha istersen komutu söyle.",
} as const;

/** The route rule id of a turn started by an offer's button (T93). */
export const PC_GRANT_RULE = "pc-permission-grant";

export const PC_GRANT_TEXT = {
  /** The offer was used, is too old or was never this session's. */
  gone: "Bu izin düğmesi artık geçerli değil; bir şey çalıştırmadım. Komutu yeniden söyle.",
  /** "Her zaman izin ver", but the row could not be switched on. */
  notSwitched: "İzni açamadım, o yüzden komutu çalıştırmadım. İzinler sayfasından deneyebilirsin.",
  /** The PC flow ended without an answer for the user. */
  notRun: "Komutu çalıştıramadım. Yeniden söyler misin?",
  /** What the model (and a dev note) reads as the user's side of the turn. */
  pressed: (scope: PcGrantScope, label: string) => `(sohbetteki düğmeye bastı: ${label} için ${scope === "once" ? "bir kez izin ver; izin kapalı kalır" : "her zaman izin ver"})`,
} as const;

export type PcGrantScope = "once" | "always";

/** What the session keeps between two turns. `call` absent: it has been retried. */
export interface PcRetry {
  call?: PcRefusedCall;
  /** End of the turn that was refused (or retried), epoch ms. */
  at: number;
}

/** "Again", as people say it and as speech recognition writes it. */
const AGAIN = "tekrar|tekrardan|yeniden|yine|bir daha|bi daha|birdaha|bidaha";
const NOW = "simdi|artik|az once|demin|hemen";
const BEFORE = `${AGAIN}|${NOW}|tamam|tamamdir|ok|okey|evet|peki|oldu|hadi|haydi|bak|ben|shadow|sana|ona|buna|onun|bunun|o|bu|gerekli|gereken|istedigin`;
/**
 * What may follow. Only words that fit any command: "ac", "kapat", "calistir", "devam et" can mean something else
 * than the refused call ("Steam'i kapat" refused, "izin verdim, ac"), so with them the model decides.
 */
const AFTER =
  `${AGAIN}|${NOW}|tamam|oldu|hadi|haydi|lutfen|sana|iste|ya|dedim|bakalim|buyur|` +
  "dene|denesene|deneyebilirsin|dener misin|deneyebilir misin|yap|yapsana|yapabilirsin|yapar misin|yapabilir misin";
const GIVEN = "verdim|verildi|veriyorum|actim|acildi|acik|aktif ettim|etkinlestirdim";
/** The whole utterance, folded; a named target ("chrome'a izin verdim") or anything else is the model's. */
const GRANTED = new RegExp(
  `^(?:(?:${BEFORE}) )*(?:izinverdim|(?:izin|izni|izini|iznini|izinler|izinleri|izinlerini|yetki|yetkiyi) (?:(?:${AGAIN}|${NOW}) )?(?:${GIVEN}))(?: (?:${AFTER}))*$`,
);

/** Whether `text` only says that the permission was given ("izin verdim", "tamam izni açtım, tekrar dene"); a question does not. */
export function parsePermissionGranted(text: string): boolean {
  return !text.includes("?") && GRANTED.test(fold(cleanTurkish(text)));
}

/** A turn's refusals once `ran` went through: those of its row and tool are gone (undefined when none is left). */
export function settleRefused(refused: readonly PcRefusedCall[] | undefined, ran: Pick<PcRefusedCall, "tool" | "rowId">): PcRefusedCall[] | undefined {
  const left = refused?.filter((c) => c.rowId !== ran.rowId || c.tool !== ran.tool);
  return left?.length ? left : undefined;
}

/**
 * What a retry turn that was not refused leaves: the refusal itself when no call of the turn reached the gate
 * (`tools` empty), "already retried" when the retried tool did, and nothing when the model only called other tools.
 */
export function afterRetry(retry: PcRetry, tools: ReadonlySet<string>, now: number): PcRetry | undefined {
  if (!retry.call) return { at: now };
  if (tools.size === 0) return retry;
  return tools.has(retry.call.tool) ? { at: now } : undefined;
}

/** The refused call a turn leaves behind; undefined when there was none or several different ones. */
export function refusalToRetry(refused: readonly PcRefusedCall[]): PcRefusedCall | undefined {
  const [first, ...rest] = refused;
  if (!first) return undefined;
  const same = (c: PcRefusedCall) => c.rowId === first.rowId && c.tool === first.tool && JSON.stringify(c.args) === JSON.stringify(first.args);
  return rest.every(same) ? first : undefined;
}
