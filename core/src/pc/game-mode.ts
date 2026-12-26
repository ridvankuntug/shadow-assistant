/**
 * Game mode from Shadow (vault plan T91): `pc_game_mode_on` / `pc_game_mode_off`, run by the tray's own
 * game mode, which stops or starts the speech services (whisper-svc, tts-svc): containers with docker, or, when
 * the PC service runs them itself (docs/13 §5.4), by its setting, which that service follows. The docker reasons
 * and waits below are about containers; with the PC service `done` means that the setting changed.
 *
 * Both are ordinary `shadow-pc` tools (tools.ts: PC state, permission row, gate, action log). What differs
 * is **when** the PC is asked and what is known by the time the user gets the answer:
 *
 * - **On.** The services that speak the answer are the ones being stopped, so the answer goes first:
 *   "Oyun modunu açıyorum…" (not "açtım": nothing has happened yet). The `pc_request` is sent once the
 *   turn has ended and its speech is out (`ToolCallOrigin.replied`, session.ts, which also bounds that
 *   wait; an answer interrupted by the user's next message waits for that message too, so "kapat" can still
 *   withdraw it). A turn cancelled before its answer was out sends nothing. "Durdur" before the request was
 *   sent withdraws it and says so in the chat (T91.5); after that it changes nothing. The permission row and
 *   the PC are checked again right before sending.
 * - **Off.** Asked at once and answered with the outcome, for at most `OFF_ANSWER_WAIT_MS` ("Kapattım");
 *   after that the answer is "kapatıyorum" and the outcome follows as below. The UI button waits for the
 *   real outcome (`ToolCallOrigin.awaitOutcome`).
 * - A failure that comes after the answer is raised as one keyed inbox item (`GAME_MODE_NOTIFICATION`),
 *   resolved by the next change that works. Success needs none: the clients show game mode from the `pc` frame.
 *
 * One change at a time. "Kapat" while "aç" still waits for its speech withdraws it.
 *
 * An older tray or service does not know the actions: `PcDesktopState.gameModeControl` is then missing and
 * the user is told to update the PC application; nothing is sent.
 */
import type { PcResponse } from "../agent-channel.js";
import type { LocalCallContext, LocalToolResult } from "../mcp-gateway.js";
import type { PcSnapshot } from "../pc-state.js";
import type { PcTargetRef } from "./permissions.js";
import { PC_NO_FALLBACK, PC_NOT_HA } from "./tool-availability.js";
import type { PcRunIo, PcToolSpec } from "./tools.js";

export const PC_GAME_MODE_ON_TOOL = "pc_game_mode_on";
export const PC_GAME_MODE_OFF_TOOL = "pc_game_mode_off";

/** Above the service's wait for the tray (110 s), which is above the tray's for docker (100 s). */
export const GAME_MODE_REQUEST_TIMEOUT_MS = 120_000;
/** How long the turn's answer to "kapat" waits for docker. */
export const OFF_ANSWER_WAIT_MS = 8_000;

export const GAME_MODE_NOTIFICATION = { source: "pc", key: "game-mode", title: "Oyun modu" } as const;

/** The permission rows, on by default (user decision, T91). */
export const GAME_MODE_REFS: readonly PcTargetRef[] = [
  { action: "game_mode_on", kind: "system", id: "game_mode_on", label: "Oyun modu" },
  { action: "game_mode_off", kind: "system", id: "game_mode_off", label: "Oyun modu" },
];

const HOW_TO_CLOSE = "Açıkken sesli komut çalışmaz; kapatmak için bana yaz ya da Oyun modunu kapat düğmesine bas.";

/** What the user hears or reads. */
export const GAME_MODE_TEXT = {
  opening: `Oyun modunu açıyorum. ${HOW_TO_CLOSE}`,
  alreadyOn: `Oyun modu zaten açık. ${HOW_TO_CLOSE}`,
  alreadyOpening: "Oyun modu zaten açılıyor.",
  closed: "Oyun modunu kapattım. Konuşma servisleri başlatıldı; sesli komut birazdan hazır olur.",
  closedWithoutServices:
    "Oyun modunu kapattım ama bilgisayarda Docker bulunamadığı için konuşma servisleri başlatılamadı; sesli komut çalışmaz.",
  alreadyClosed: "Oyun modu zaten kapalı.",
  closing: "Oyun modunu kapatıyorum; konuşma servisleri başlatılıyor. Bir sorun çıkarsa bildirim olarak yazarım.",
  withdrawn: "Oyun modunu açmaktan vazgeçtim; açılmadı.",
  busyOpening: "Oyun modu şu an açılıyor; bitince tekrar dene.",
  busyClosing: "Oyun modu şu an kapatılıyor; bitince tekrar dene.",
  update: "Bilgisayardaki Shadow uygulaması güncellenmeli; bu sürüm oyun modunu buradan açıp kapatamıyor.",
  stateUnknown: "Bilgisayarın durumu henüz gelmedi; birkaç saniye sonra tekrar dene.",
  notSaved: " Durum bilgisayara kaydedilemedi; bilgisayar yeniden başlarsa eski haline dönebilir.",
  notAllowed: "Oyun modu açılmadı: izni bu arada kapatıldı.",
  notConnected: "Oyun modu açılmadı: bilgisayar bağlı değil.",
  noSession: "Oyun modu açılmadı: bilgisayarda oturum açık değil.",
  noState: "Oyun modu açılmadı: bilgisayarın durumu henüz gelmedi. Birkaç saniye sonra tekrar dene.",
} as const;

/** What a later outcome raises (`NotificationCenter.raise`'s input, the part used here). */
export interface GameModeNotice {
  source: string;
  key: string;
  title: string;
  body: string;
  renotify: true;
}

export interface PcGameModeOptions {
  state: () => PcSnapshot | undefined;
  /** Raises the outcome the user was not told in the answer. */
  notify?: (notice: GameModeNotice) => Promise<unknown>;
  /** A change worked: an older failure notice no longer holds. */
  resolved?: () => Promise<unknown>;
  log?: (level: "info" | "warn", msg: string) => void;
  offAnswerWaitMs?: number;
}

interface Change {
  on: boolean;
  /** True once the request is on its way: it can no longer be withdrawn. */
  sent: boolean;
  withdrawn: boolean;
  result: Promise<PcResponse>;
}

const reason = (r: PcResponse): string | undefined => {
  const v = (r.data as { reason?: unknown } | null | undefined)?.reason;
  return typeof v === "string" ? v : undefined;
};
const flag = (r: PcResponse, name: string): boolean => (r.data as Record<string, unknown> | null | undefined)?.[name] === true;

/** Why a change did not (or may not have) happened, for the user. */
export function gameModeFailureText(on: boolean, r: PcResponse): string {
  const failed = on ? "Oyun modu açılamadı" : "Oyun modu kapatılamadı";
  const unknown = `oyun modunun ${on ? "açılıp açılmadığı" : "kapanıp kapanmadığı"} henüz bilinmiyor.`;
  switch (r.code) {
    case "rejected":
    case "unsupported":
      return GAME_MODE_TEXT.update;
    case "no_session":
      return `${failed}: bilgisayarda oturum açık değil.`;
    case "interrupted":
      return `Bilgisayarla bağlantı koptu; ${unknown}`;
    case "timeout":
      return `Bilgisayar zamanında yanıt vermedi; ${unknown}`;
  }
  switch (reason(r)) {
    case "docker_missing":
      return `${failed}: bilgisayarda Docker bulunamadı.`;
    case "docker_failed": {
      const code = (r.data as { exitCode?: unknown }).exitCode;
      const suffix = typeof code === "number" ? ` (Docker hata kodu ${code})` : "";
      return on
        ? `${failed}: konuşma servisleri durdurulamadı${suffix}. Biri durmuş olabilir; oyun modunu kapat yazarsan ikisi de yeniden başlatılır.`
        : `${failed}: konuşma servisleri başlatılamadı${suffix}. Biri başlamış olabilir; oyun modu hâlâ açık.`;
    }
    case "busy":
      return `${failed}: bilgisayarda başka bir Docker işlemi sürüyor. Birazdan tekrar dene.`;
    case "timeout":
      // The tray ended docker at its time limit; the engine may still have done the work.
      return `Docker işlemi zamanında bitmedi; ${unknown} Bilgisayarda Docker'ı kontrol edip tekrar dene.`;
    case undefined:
      // The service's own `failed` (the pipe broke, the tray did not answer in time): the tray may have done it.
      if (r.code === "failed") return `Bilgisayardan sonuç alınamadı; ${unknown}`;
  }
  return `${failed}: bilgisayar komutu yerine getiremedi.`;
}

const done = (text: string, model = text): LocalToolResult => ({ text: model, isError: false, user: { text, status: "done" } });
const failure = (text: string): LocalToolResult => ({ text: `${text} ${PC_NO_FALLBACK}`, isError: true, user: { text, status: "error" } });

function offResult(r: PcResponse): LocalToolResult {
  if (!(r.ok && r.code === "done")) return failure(gameModeFailureText(false, r));
  if (flag(r, "already")) return done(GAME_MODE_TEXT.alreadyClosed);
  const text = flag(r, "servicesNotStarted") ? GAME_MODE_TEXT.closedWithoutServices : GAME_MODE_TEXT.closed;
  return done(flag(r, "notSaved") ? text + GAME_MODE_TEXT.notSaved : text);
}

export class PcGameMode {
  private current: Change | undefined;
  /** docker timed out: the services may not be as the reported game mode says, so "aç" asks the PC even when it is reported on. */
  private unsure = false;

  constructor(private readonly o: PcGameModeOptions) {}

  /** `pc_game_mode_on`: answers now, asks the PC after the answer is out (header). */
  on(ctx: LocalCallContext, io: PcRunIo): LocalToolResult {
    const cur = this.current;
    if (cur) return cur.on ? done(GAME_MODE_TEXT.alreadyOpening) : failure(GAME_MODE_TEXT.busyClosing);
    const unusable = this.unusable();
    if (unusable) return this.refuse(io, unusable);
    if (this.o.state()?.pc?.gameMode && !this.unsure) {
      io.record("done");
      return done(GAME_MODE_TEXT.alreadyOn);
    }
    const change: Change = { on: true, sent: false, withdrawn: false, result: Promise.resolve(NOT_SENT) };
    this.current = change;
    change.result = this.openAfterReply(change, ctx, io).finally(() => this.end(change));
    return done(
      GAME_MODE_TEXT.opening,
      `${GAME_MODE_TEXT.opening} (Not open yet: it opens after your answer has been spoken. Tell the user exactly this; do not say it is open.)`,
    );
  }

  /** `pc_game_mode_off`: asks the PC now (header). */
  async off(ctx: LocalCallContext, io: PcRunIo): Promise<LocalToolResult> {
    let change = this.current;
    if (change?.on) {
      if (change.sent) return this.refuse(io, GAME_MODE_TEXT.busyOpening);
      change.withdrawn = true;
      this.end(change);
      io.record("done");
      return done(GAME_MODE_TEXT.withdrawn);
    }
    if (!change) {
      const unusable = this.unusable();
      if (unusable) return this.refuse(io, unusable);
      // Always asked, also when game mode is reported off: after a failed stop the tray starts the services again.
      change = { on: false, sent: true, withdrawn: false, result: io.request(GAME_MODE_REQUEST_TIMEOUT_MS) };
      this.current = change;
      const started = change;
      change.result = change.result.finally(() => this.end(started));
    }
    const { result } = change;
    const r = ctx.origin.awaitOutcome === true ? await result : await within(result, this.o.offAnswerWaitMs ?? OFF_ANSWER_WAIT_MS);
    if (r) {
      this.recordAnswer(io, r);
      if (r.ok) void this.resolve();
      return offResult(r);
    }
    void result.then((late) => {
      this.recordAnswer(io, late);
      if (!late.ok) return this.raise(gameModeFailureText(false, late));
      return flag(late, "servicesNotStarted") ? this.raise(GAME_MODE_TEXT.closedWithoutServices) : this.resolve();
    });
    return done(GAME_MODE_TEXT.closing);
  }

  private async openAfterReply(change: Change, ctx: LocalCallContext, io: PcRunIo): Promise<PcResponse> {
    // No turn to wait for (a caller without one): the PC is asked at once.
    const replied = (await ctx.origin.replied?.().catch(() => "delivered" as const)) ?? "delivered";
    if (change.withdrawn) return NOT_SENT;
    if (replied === "stopped") {
      this.log("info", "not sent: the user pressed stop");
      ctx.origin.tell?.(GAME_MODE_TEXT.withdrawn);
      return NOT_SENT;
    }
    if (replied === "cancelled") {
      this.log("info", "not sent: the turn was cancelled before its answer");
      return NOT_SENT;
    }
    if (!io.allowed()) {
      io.record("not_allowed");
      await this.raise(GAME_MODE_TEXT.notAllowed);
      return NOT_SENT;
    }
    const gone = this.unsendable();
    if (gone) {
      io.record("unavailable");
      await this.raise(gone);
      return NOT_SENT;
    }
    change.sent = true;
    const r = await io.request(GAME_MODE_REQUEST_TIMEOUT_MS);
    this.recordAnswer(io, r);
    if (r.ok && r.code === "done") await this.resolve();
    else await this.raise(gameModeFailureText(true, r));
    return r;
  }

  private unusable(): string | undefined {
    const pc = this.o.state()?.pc;
    if (!pc) return GAME_MODE_TEXT.stateUnknown;
    return pc.gameModeControl ? undefined : GAME_MODE_TEXT.update;
  }

  /** Why the PC cannot be asked any more, after "açıyorum" was already said. */
  private unsendable(): string | undefined {
    const now = this.o.state();
    if (now?.state === "no_session") return GAME_MODE_TEXT.noSession;
    if (now?.state !== "full") return GAME_MODE_TEXT.notConnected;
    if (!now.pc) return GAME_MODE_TEXT.noState;
    return now.pc.gameModeControl ? undefined : GAME_MODE_TEXT.update;
  }

  private refuse(io: PcRunIo, text: string): LocalToolResult {
    io.record("unavailable");
    return failure(text);
  }

  private end(change: Change): void {
    if (this.current === change) this.current = undefined;
  }

  private recordAnswer(io: PcRunIo, r: PcResponse): void {
    if (r.ok) this.unsure = false;
    else if (reason(r) === "timeout") this.unsure = true;
    io.record(r.ok && r.code === "done" ? "done" : r.code === "timeout" || reason(r) === "timeout" ? "timeout" : "failed");
  }

  private async raise(body: string): Promise<void> {
    try {
      await this.o.notify?.({ ...GAME_MODE_NOTIFICATION, body, renotify: true });
    } catch (err) {
      this.log("warn", `outcome not raised: ${(err as Error)?.name ?? "error"}`);
    }
  }

  private async resolve(): Promise<void> {
    try {
      await this.o.resolved?.();
    } catch (err) {
      this.log("warn", `old notice not resolved: ${(err as Error)?.name ?? "error"}`);
    }
  }

  private log(level: "info" | "warn", msg: string): void {
    this.o.log?.(level, `[shadow-core] game mode: ${msg}`);
  }
}

/** The result of a change that never reached the PC; nobody reads it. */
const NOT_SENT: PcResponse = { requestId: "", ok: false, code: "failed" };

/** The value of `p`, or undefined when it takes longer than `ms`. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The two tools; without `mode` (the static catalogue of names and levels) they have no `run`. */
export function gameModeToolSpecs(mode?: PcGameMode): PcToolSpec[] {
  return [
    {
      name: PC_GAME_MODE_ON_TOOL,
      action: "game_mode_on",
      label: "Oyun modu",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında oyun modunu açar: oyun için bellek ve ekran kartı boşalsın diye konuşma servislerini durdurur. " +
        "'Oyun modunu aç', 'oyun moduna geç', 'oyun oynayacağım, yer aç' için. Açıkken sesli komut çalışmaz. " +
        `Bir oyunu başlatmaz (o pc_play_game). ${PC_NOT_HA}`,
      done: GAME_MODE_TEXT.opening,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      ...(mode ? { run: async (ctx, io) => mode.on(ctx, io) } : {}),
    },
    {
      name: PC_GAME_MODE_OFF_TOOL,
      action: "game_mode_off",
      label: "Oyun modu",
      level: "write",
      description:
        "Kullanıcının Windows bilgisayarında oyun modunu kapatır ve konuşma servislerini yeniden başlatır. " +
        `'Oyun modunu kapat', 'oyun modundan çık' için. Çalışan oyunu kapatmaz. ${PC_NOT_HA}`,
      done: GAME_MODE_TEXT.closed,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      ...(mode ? { run: (ctx, io) => mode.off(ctx, io) } : {}),
    },
  ];
}
