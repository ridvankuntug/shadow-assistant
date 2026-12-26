/**
 * The `shadow-pc` model tools on the agent channel (vault plan T62.1; docs/11 D2,
 * docs/13 §1.7, §2.2).
 *
 * Only the actions the PC side runs today get a tool: the three power actions
 * (run by the Windows service, also without a signed-in user), `pc_lock`
 * (run by the tray; without one the service answers itself), the app tools of
 * `apps.ts` (T31), the site / search tools of `sites.ts` (T32), `pc_play_game` of `games.ts` (T33) and `pc_media` /
 * `pc_volume` of `media.ts` (T77); all run by the tray. Every other docs/11 D2
 * action is answered `unsupported` by the tray until its Group F task, so it has
 * no tool here: the model cannot offer what the PC cannot do.
 *
 * | Tool          | Level (code, not services.yaml) | Permission row (docs/11 D3) |
 * |---------------|---------------------------------|-----------------------------|
 * | `pc_lock`     | write                           | `lock · system:lock`        |
 * | `pc_sleep`    | confirm (Q1: asks every time)   | `sleep · system:sleep`      |
 * | `pc_shutdown` | confirm                         | `shutdown · system:shutdown`|
 * | `pc_restart`  | confirm                         | `restart · system:restart`  |
 * | `pc_open_app`, `pc_focus_app` (T92), `pc_close_app` | write; `pc_force_close_app` confirm (asks every time) | `apps.ts` (T31) |
 * | `pc_open_site`, `pc_web_search`, `pc_youtube`, `pc_watch` | write | `sites.ts` (T32, T35) |
 * | `pc_play_game` | write | `games.ts` (T33) |
 * | `pc_media`, `pc_volume` | write; `pc_volume` `up` / `down` ask (`PcResolution.confirm`) | `media.ts` (T77) |
 * | `pc_game_mode_on`, `pc_game_mode_off` | write | `game-mode.ts` (T91; rows on by default, `PcToolSpec.run`) |
 *
 * One call (docs/11 D4, adapted to v0.2: the agent channel instead of `/pc`; T30):
 * 1. Gateway: arguments, then the PC state (`tool-availability.ts`, T13.2:
 *    hidden and refused while `off` / `dev`, desktop tools also in `no_session`).
 *    No row is added for a PC that could not have run the command.
 * 2. `prepare`, in this order, each refusal ending the call **without** a
 *    confirmation:
 *    a. target: the spec's `resolve` hook (T31 apps, T32 sites), otherwise the
 *       fixed system row. Not found: no row.
 *    b. D8 desktop state, for `opensWindow` actions only (apps, sites, searches,
 *       games): locked → tried anyway (T31.1, games since 2026-12-12 (T33);
 *       `PC_OPEN_WHILE_LOCKED`; the lock is not opened, the secure desktop
 *       untouched; a `done` answer while locked says so). With the switch off:
 *       "Bilgisayar kilitli; açınca tekrar söyle." (nothing queued, no row).
 *       Fullscreen → the call goes on but must ask (`plan.confirm`, "Oyun tam
 *       ekranda…"). Lock, close and power never open a window, so they run while locked.
 *    c. the permission row. Missing or off: `recordRefusal()` (the row is
 *       created **off**, or its counter bumped), "bu komut izinli değil"
 *       (at most MAX_NEW_PC_ROWS_PER_TURN rows are created per turn, docs/11
 *       D5 "Abuse limits" / D9: further refusals of that turn add nothing),
 *       (decision 2: a refusal is terminal; a "shall I?" card would let a voice
 *       "evet" bypass the switch). Store unavailable: refused, nothing written.
 *       A call the user granted once with the chat button (T93, `ctx.grantOnce`)
 *       passes this check here and in the handler, for its own row only.
 *    Then a plan for the gate: the confirmation text (if any) and the resolved
 *    target, which the handler runs.
 * 3. The Core's gate (`Session.gate`): `write` runs, `confirm` asks (button or
 *    voice), a fullscreen plan asks too, read-only mode denies all.
 * 4. Handler: the row of the same target is looked up again (it may have been
 *    switched off during the confirmation), the lock again for `opensWindow`
 *    (only with `PC_OPEN_WHILE_LOCKED` off),
 *    then one `pc_request` (`op:"run"`, the tool name as the action, the
 *    resolved target and params if any) through `AgentChannel.request()`; its
 *    code becomes the tool text below. Nothing is retried.
 * 5. Every decision is one line of the action log (`action-log.ts`, docs/11
 *    D9): refusals in `prepare`, `declined` / `timeout` / `unavailable` through
 *    the gateway's `notRun`, the answer in the handler. A power action is
 *    logged `submitted` before it is sent (its completion cannot be observed);
 *    a later failure adds a second line.
 * 6. Tier 0 (T36, `pc/direct.ts`) calls these same tools through the gateway with the
 *    session's gate. Every refusal of `prepare` that is decided here (row, list, lock) and
 *    every PC answer carries its Turkish text alone (`LocalToolResult.user`, `PC_USER_TEXT`),
 *    which tier 0 says without a model; the model never gets it. A resolution failure has
 *    none (nothing ran, no row): tier 0 then hands the turn to the model.
 *
 * Power (T34, docs/11 D2/D4 for v0.2): the Core runs on the Pi, so a power
 * action takes only the PC down, never Shadow; the confirmation names the PC
 * and, for shut down and restart, warns that unsaved work can be lost (the
 * service forces other sessions' apps closed, docs/13 §1.7). The delay that
 * lets the answer arrive first is the service's own (docs/13 §8.5: no delay
 * parameter is sent). A power action is not sent once its turn is cancelled
 * or over, or once the PC left the channel (the gateway's interruption reaches
 * the handler through `ctx.signal`).
 *
 * The model only ever reads the permission list through `PcPermissionView`
 * (lookup + recordRefusal); it has no way to switch a row (docs/11 D3).
 *
 * Texts: Turkish for what the user hears, English for the instructions to the
 * model. Every refusal and failure tells the model not to use a Home Assistant
 * device instead: the live HA has a device named "Bilgisayar", and switching it
 * off is not putting the PC to sleep (T14.8 finding 1).
 */
import type { z } from "zod";
import type { PcRequest, PcResponse, PcResponseCode } from "../agent-channel.js";
import {
  GATEWAY_MESSAGES,
  type GatewaySource,
  type LocalCallContext,
  type LocalNotRunReason,
  type LocalTool,
  type LocalToolResult,
  type LocalUserText,
} from "../mcp-gateway.js";
import { EXTERNAL_SOURCES, externalText } from "../external-text.js";
import type { PcSnapshot } from "../pc-state.js";
import type { ServiceDef } from "../services.js";
import type { PcActionConfirm, PcActionDecision, PcActionSink } from "./action-log.js";
import type { PcAction, PcLookup, PcPermissionView, PcTargetRef } from "./permissions.js";
import { appToolSpecs, NO_APP_INVENTORY, PcAppInventory, type AppInventorySource, type PcAppInventoryOptions } from "./apps.js";
import { gameForAppName, gameToolSpecs, NO_GAME_INVENTORY, PcGameInventory, type GameInventorySource } from "./games.js";
import { gameModeToolSpecs, PcGameMode, type PcGameModeOptions } from "./game-mode.js";
import { siteToolSpecs, type SiteResolveOptions } from "./sites.js";
import { PC_MEDIA_TOOL, PC_MEDIA_TOOL_SPECS } from "./media.js";
import { NOT_IN_FRONT_NOTE, windowPlace } from "./window-place.js";
import { PC_LOCK_TOOL, PC_NO_FALLBACK, PC_NOT_HA, PC_POWER_TOOLS, PC_SERVICE, PC_TOOL_MESSAGES } from "./tool-availability.js";

/** What the tools need of the agent channel (`AgentChannel.request`). */
export interface PcCommandChannel {
  request(req: PcRequest, opts?: { timeoutMs?: number }): Promise<PcResponse>;
  /** The connected agent (`AgentChannel.agent`); its `connectedAt` tells one connection from the next (T31 app list). */
  agent?(): { connectedAt: number } | null;
}

export interface PcToolsOptions {
  /**
   * The agent channel, read at call time (index.ts builds it after the gateway). Undefined: the
   * endpoint is off; the PC state then stays `off` and the tools are hidden anyway.
   */
  channel: () => PcCommandChannel | undefined;
  /** The permission list, lookup and recordRefusal only (docs/11 D3 "Structural separation"). */
  permissions: PcPermissionView;
  /**
   * The PC state, read at call time for the docs/11 D8 rules and the log. Absent: the desktop
   * flags are unknown (no lock / fullscreen rule applies, the log writes `state: null`).
   */
  state?: () => PcSnapshot;
  /** The action log (docs/11 D9); absent = nothing logged (tests). */
  actions?: PcActionSink;
  /** One short Core-log line per call: tool, decision, code. Never arguments or texts. */
  log?: (level: "info" | "warn", msg: string) => void;
  /** The DNS lookup of the site tool (tests); absent = the system resolver. */
  sites?: SiteResolveOptions;
  /** The app list (tests); absent = the tray's AppsFolder list over `channel` (`PcAppInventory`, T31). */
  apps?: AppInventorySource;
  /** The installed games (tests); absent = the tray's game list over `channel` (`PcGameInventory`, T33). */
  games?: GameInventorySource;
  /** Game mode (T91): where an outcome goes that comes after the answer. */
  gameMode?: Pick<PcGameModeOptions, "notify" | "resolved" | "offAnswerWaitMs">;
  /** Tests only: overrides `PC_OPEN_WHILE_LOCKED` (not a setting; the constant is the switch). */
  openWhileLocked?: boolean;
}

/**
 * docs/11 D8 (T31.1, user decision 2026-12-11; games too since 2026-12-12, T33): a window-opening
 * action (app, site, search, game) is tried while the PC is locked too; nothing unlocks the PC or touches the secure desktop, the tray
 * starts it on the signed-in user's desktop as usual, and a `done` answer while still locked adds
 * `PC_USER_TEXT.openedWhileLocked`. Set to `false` to bring back the earlier refusal ("Bilgisayar
 * kilitli; açınca tekrar söyle.", nothing sent); the tray has the same switch (`PcLockPolicy`).
 */
export const PC_OPEN_WHILE_LOCKED: boolean = true;

/**
 * docs/11 D5 "Abuse limits" (threat model D9): a refusal creates at most this many new rows per
 * turn, over all PC tools; further refusals of that turn are still refused but add nothing.
 */
export const MAX_NEW_PC_ROWS_PER_TURN = 3;
/** Turns whose new-row count is remembered (oldest dropped first). */
const MAX_TRACKED_TURNS = 256;

/**
 * The target of one call, from a spec's `resolve` hook (docs/11 D4/D5): the
 * permission row to check and what to send. Not found: the text for the model,
 * no row is added.
 */
export type PcResolution =
  | {
      ok: true;
      ref: PcTargetRef;
      /** `pc_request.target` (e.g. a normalized host); absent for fixed system targets. */
      target?: string;
      /** `pc_request.params`: numbers, enums and a checked title id only (docs/11 D9). */
      params?: Record<string, unknown>;
      /**
       * Sent instead, once, when the PC answers `rejected` to `params` (T35.2: an older tray or service does not
       * know a param and has done nothing); the `done` text is then the one of these.
       */
      fallbackParams?: Record<string, unknown>;
      /** T35.2: the name of the list entry `params` opens, for `doneText`. */
      title?: string;
      /**
       * T35.3: a step that costs something (a song search) and completes what is sent. Runs in the handler, so
       * only after the permission row, the D8 question and any confirmation; must not reject.
       */
      complete?: (signal: AbortSignal | undefined) => Promise<PcCompletion>;
      /** The confirmation text naming the target, if the call asks (Turkish). */
      summary?: string;
      /**
       * Ask for this call although the tool's level is `write` (T77: relative volume, the T38 level rule);
       * logged `confirm: "level"`. Never lowers a level.
       */
      confirm?: boolean;
    }
  | {
      ok: false;
      /**
       * `ambiguous`: several targets fit (T31, the model asks back); `not_allowed`: a target that is never allowed (D2 deny list);
       * `failed`: the arguments do not make a command (T77: `pc_volume set` without `percent`).
       */
      decision: Extract<PcActionDecision, "not_found" | "unavailable" | "ambiguous" | "not_allowed" | "failed">;
      text: string;
      /**
       * The Turkish part alone (T36): tier 0 says it and ends the turn. Absent (an ambiguous name,
       * a question back): tier 0 hands the turn to the model, which asks.
       */
      user?: string;
    };

/** What `PcResolution.complete` adds; an empty one sends the call as it was resolved. */
export interface PcCompletion {
  params?: Record<string, unknown>;
  fallbackParams?: Record<string, unknown>;
  /** For `doneText`; text from outside, whose source is `titleSource` (then only for the model, wrapped). */
  title?: string;
  titleSource?: string;
  /** Said before the `done` text (Turkish): why the call did less than asked. */
  note?: string;
}

export interface PcToolSpec {
  name: string;
  action: PcAction;
  /** The row label on the "İzinler" page (fixed targets; `resolve` gives its own). */
  label: string;
  level: "write" | "confirm";
  description: string;
  /** User-facing text of a `done` answer. */
  done: string;
  /**
   * The `done` text from the answer's `data` and the params sent (T77: "Zaten duraklatılmış.", "Bilgisayarın sesi
   * yüzde 30."); absent = `done`. `title`: the resolution's (T35.2), wrapped as external text for the model.
   */
  doneText?(data: unknown, params: Record<string, unknown> | undefined, title?: string): string;
  /**
   * The confirmation text of a fixed-target tool that asks (Turkish; docs/11 D4: names the
   * target). Tools with `resolve` give theirs in the resolution.
   */
  confirmText?: string;
  /** Texts for PC answer codes that mean something specific for this tool (e.g. `not_found` = "not running"). */
  codes?: Partial<Record<Exclude<PcResponseCode, "done" | "already_locked">, string>>;
  /**
   * The Turkish part alone of `codes` (what tier 0 says without a model, T36); a code missing
   * here falls back to the generic `PC_USER_TEXT.codes` one.
   */
  userCodes?: Partial<Record<Exclude<PcResponseCode, "done" | "already_locked">, string>>;
  /**
   * T86.2 (apps): the `done` text and answer-code texts with the resolved target's display name, Turkish only;
   * they come before `done`, `codes` and `userCodes`, so the user hears which app was picked. `data`: the answer's (T92, the window).
   */
  named?(target: string, data?: unknown): { done: string; codes: Partial<Record<Exclude<PcResponseCode, "done" | "already_locked">, string>> };
  annotations: Record<string, unknown>;
  /** Arguments (zod); none when absent. */
  shape?: z.ZodRawShape;
  /**
   * docs/11 D8: the action brings a window to the front (apps, sites, searches, games).
   * Asks first while a game is fullscreen; while the PC is locked it is tried anyway
   * (`PC_OPEN_WHILE_LOCKED`; refused when that is off).
   */
  opensWindow?: boolean;
  /** The D8 question of a tool that opens nothing (T92, `pc_focus_app`); absent = `PC_TOOLS_TEXT.fullscreenAsk`. */
  fullscreenAsk?(target: string): string;
  /**
   * Target resolution (docs/11 D4 "resolve target"; T31 apps, T32 sites).
   * Absent: the fixed system row of `action` with `label`. May be async (DNS).
   */
  resolve?(args: Record<string, unknown>): PcResolution | Promise<PcResolution>;
  /**
   * Replaces the handler's one request and its answer (T91, game mode), after the row check: the tool
   * decides itself when the PC is asked and what is said, and writes its own log line (`io.record`).
   */
  run?(ctx: LocalCallContext, io: PcRunIo): Promise<LocalToolResult>;
}

/** What `PcToolSpec.run` gets: this call's request, row and log line. All usable after the call has returned. */
export interface PcRunIo {
  /** Sends the tool's `pc_request` (action = the tool name, no target) and resolves with its answer; never rejects. */
  request(timeoutMs: number): Promise<PcResponse>;
  /** Whether the permission row is on now (or was granted for this one call, T93). */
  allowed(): boolean;
  record(decision: PcActionDecision): void;
}

/** Shared tail of every tool description: which requests belong here and not to Home Assistant. */
const NOT_HA = PC_NOT_HA;

const POWER_NOTE = "Sistem önce kullanıcıdan onay alır. Shadow çalışmaya devam eder; yalnız bilgisayar kapanır.";

/** Shut down and restart close the user's apps without asking them (docs/13 §1.7 `SHUTDOWN_FORCE_OTHERS`). */
const UNSAVED_WORK = "Açık programlar kapanır; kaydedilmemiş işler kaybolabilir.";

const SYSTEM_TOOL_SPECS: readonly PcToolSpec[] = [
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
    confirmText: "Bilgisayar uyku moduna alınsın mı?",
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
    confirmText: `Bilgisayar kapatılsın mı? ${UNSAVED_WORK}`,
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
    confirmText: `Bilgisayar yeniden başlatılsın mı? ${UNSAVED_WORK}`,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  },
];

/**
 * Every `shadow-pc` tool. `sites` injects the site tool's DNS lookup (tests); `apps` / `games` are where the
 * app and game tools get the PC's lists (absent: none, for the static catalogue of names and levels).
 * `pc_open_app` checks the games first (T33, docs/11 D5).
 */
export function pcToolSpecs(o: { sites?: SiteResolveOptions; apps?: AppInventorySource; games?: GameInventorySource; gameMode?: PcGameMode } = {}): PcToolSpec[] {
  const games = o.games ?? NO_GAME_INVENTORY;
  return [
    ...SYSTEM_TOOL_SPECS,
    ...appToolSpecs(o.apps ?? NO_APP_INVENTORY, (spoken) => gameForAppName(spoken, games)),
    ...siteToolSpecs(o.sites),
    ...gameToolSpecs(games),
    ...PC_MEDIA_TOOL_SPECS,
    ...gameModeToolSpecs(o.gameMode),
  ];
}

export const PC_TOOL_SPECS: readonly PcToolSpec[] = pcToolSpecs();

/** Appended to every refusal and failure so the model does not reach for the HA device instead. */
const NO_FALLBACK = PC_NO_FALLBACK;

/**
 * What tier 0 tells the user (docs/11 D7, T36): the Turkish part of the model texts below, without
 * the instructions for the model. Handed beside the result (`LocalToolResult.user`), never to the model.
 */
export const PC_USER_TEXT = {
  notAllowed: "Bu komut izinli değil.",
  /** T86.2: an app command names the app whose row is off. */
  appNotAllowed: (app: string) => `${app} için bu komut izinli değil.`,
  listUnavailable: "Bilgisayar izin listesi kullanılamıyor; bilgisayar komutları şu an çalışmıyor.",
  /** T92: only this command's rows could not be read. */
  rowsUnavailable: "Bu komutun izinleri okunamadı; komut şu an çalışmıyor.",
  noChannel: "Bilgisayar kapalı.",
  desktopLocked: "Bilgisayar kilitli; açınca tekrar söyle.",
  /** docs/11 D8 (T31.1): appended to a window-opening action's `done` text while the PC is still locked. */
  openedWhileLocked: "Bilgisayar kilitli; kilidi açınca görürsün.",
  /** Tier 0 only: the claimed row's target is not what the name resolves to now (`LocalCallContext.expectRowId`). */
  targetChanged: "Bunu bilgisayarda artık aynı adla bulamadım; bir şey açılmadı.",
  codes: {
    no_session: "Bilgisayarda oturum açık değil; bu komut şu an çalışmıyor.",
    locked: "Bilgisayar kilitli; komut çalıştırılmadı.",
    unsupported: "Bilgisayar bu komutu henüz desteklemiyor.",
    rejected: "Bilgisayar komutu kabul etmedi; hiçbir şey yapılmadı.",
    not_found: "Bilgisayar komutu yerine getiremedi.",
    failed: "Bilgisayar komutu yerine getiremedi.",
    /** T77: `pc_media` found no media session (its spec has the same text). */
    no_media: "Bilgisayarda çalan bir şey yok.",
    interrupted: "Bilgisayarla bağlantı koptu; komutun yapılıp yapılmadığı bilinmiyor.",
    timeout: "Bilgisayar zamanında yanıt vermedi; komutun yapılıp yapılmadığı bilinmiyor.",
  } satisfies Record<Exclude<PcResponseCode, "done" | "already_locked">, string>,
} as const;

const userText = (text: string, status: LocalUserText["status"]): LocalUserText => ({ text, status });

/** Texts for the model (Turkish part for the user). */
export const PC_TOOLS_TEXT = {
  /** `app`: the display name of the app the command resolved to (T86.2). */
  notAllowed: (rowAdded: boolean, app?: string) =>
    `The user's PC permission list does not allow this.${rowAdded ? " A switched-off row was added." : ""} ` +
    `Tell the user '${app !== undefined ? `${externalText(EXTERNAL_SOURCES.pc, app)} için ` : ""}bu komut izinli değil' and nothing about where to allow it: the app shows buttons under your answer when it can. ` +
    `Only if the user asks how, name those buttons or the 'İzinler' page. Do not retry now and do not try another tool for the same goal. ` +
    `If the user later says they gave the permission, call this tool again: the list is checked every time.`,
  listUnavailable: `${PC_USER_TEXT.listUnavailable} ${NO_FALLBACK}`,
  noChannel: `${PC_USER_TEXT.noChannel} ${NO_FALLBACK}`,
  alreadyLocked: "Bilgisayar zaten kilitliydi; bir şey yapılmadı.",
  /**
   * A power action not sent because its turn was cancelled or ended first (docs/11 D4); the gateway's own text.
   * (Not sent because the PC left the channel: the gateway answers with its interruption text instead.)
   */
  turnGone: GATEWAY_MESSAGES.noTurn,
  /** docs/11 D8 with `PC_OPEN_WHILE_LOCKED` off: a window-opening action while the PC is locked (not queued). */
  desktopLocked: `${PC_USER_TEXT.desktopLocked} ${NO_FALLBACK}`,
  /** docs/11 D8 (Q3): the confirmation of a window-opening action while a game is fullscreen; names the target (D4). */
  fullscreenAsk: (target: string) => `Oyun tam ekranda; ${target} açarsam öne gelir. Açayım mı?`,
  /** Per PC answer code; `done` comes from the tool's spec. */
  codes: {
    no_session: `${PC_USER_TEXT.codes.no_session} ${NO_FALLBACK}`,
    locked: `${PC_USER_TEXT.codes.locked} ${NO_FALLBACK}`,
    unsupported: `${PC_USER_TEXT.codes.unsupported} ${NO_FALLBACK}`,
    rejected: `${PC_USER_TEXT.codes.rejected} ${NO_FALLBACK}`,
    not_found: `${PC_USER_TEXT.codes.not_found} ${NO_FALLBACK}`,
    failed: `${PC_USER_TEXT.codes.failed} ${NO_FALLBACK}`,
    no_media: `${PC_USER_TEXT.codes.no_media} ${NO_FALLBACK}`,
    interrupted: PC_TOOL_MESSAGES.interrupted,
    timeout: `${PC_USER_TEXT.codes.timeout} ${NO_FALLBACK}`,
  } satisfies Record<Exclude<PcResponseCode, "done" | "already_locked">, string>,
} as const;

/** The refusal of a row that is off or missing, for the model and for tier 0; an app is named (T86.2). */
function notAllowedResult(ref: PcTargetRef, rowAdded: boolean): LocalToolResult {
  const app = ref.kind === "app" ? ref.label : undefined;
  return {
    text: PC_TOOLS_TEXT.notAllowed(rowAdded, app),
    isError: true,
    user: userText(app !== undefined ? PC_USER_TEXT.appNotAllowed(app) : PC_USER_TEXT.notAllowed, "denied"),
  };
}

/** `user` marked as "the target is not there (any more) or may never be opened" (`LocalUserText.targetGone`, T37). */
const targetGone = (user: LocalUserText): LocalUserText => ({ ...user, targetGone: true });

/** The name leads to another row than the claimed one, or to none. */
function targetChangedResult(): LocalToolResult {
  return { text: PC_USER_TEXT.targetChanged, isError: true, user: targetGone(userText(PC_USER_TEXT.targetChanged, "error")) };
}

function rowRef(spec: PcToolSpec): PcTargetRef {
  return { action: spec.action, kind: "system", id: spec.action, label: spec.label };
}

/** What `prepare` hands the handler (and the log) through the gateway's plan. */
interface PcPrepared {
  ref: PcTargetRef;
  target?: string;
  params?: Record<string, unknown>;
  fallbackParams?: Record<string, unknown>;
  title?: string;
  complete?: (signal: AbortSignal | undefined) => Promise<PcCompletion>;
  confirm: PcActionConfirm;
}

/** The log decision of one PC answer (docs/11 D9). */
export function pcAnswerDecision(r: PcResponse): PcActionDecision {
  if ((r.code === "done" || r.code === "already_locked") && r.ok) return "done";
  switch (r.code) {
    case "timeout":
      return "timeout";
    case "locked":
      return "locked";
    case "no_session":
      return "unavailable";
    case "not_found":
    case "no_media":
      return "not_found";
    default:
      return "failed";
  }
}

/**
 * The PC answers that only say "nothing to do / not there" (T98.5): still `isError` for the model, but no
 * `tool_error` development note. Per tool, because the same code can mean a failure elsewhere: `not_found` is
 * "not running" for these app tools, but for `pc_open_app` / `pc_play_game` it is a target the Core's own list
 * still had. A code that may hide a failure does not belong here.
 */
export const PC_EXPECTED_CODES: ReadonlyMap<string, readonly PcResponseCode[]> = new Map<string, readonly PcResponseCode[]>([
  [PC_MEDIA_TOOL, ["no_media"]],
  ["pc_focus_app", ["not_found"]],
  ["pc_close_app", ["not_found"]],
  ["pc_force_close_app", ["not_found"]],
]);

function isPrepared(v: unknown): v is PcPrepared {
  return typeof v === "object" && v !== null && typeof (v as PcPrepared).ref === "object";
}

/**
 * The tool text for one `pc_response` (or the channel's own `interrupted` / `timeout`), with its user text (T36).
 * `titleSource`: the title was written by a stranger (T35.3). The user text then goes without it: what tier 0 says
 * reaches the model later as Shadow's own words (`Session.addDirectNote`) and is logged, where nothing marks it.
 * `params`: what was sent (`spec.doneText`, T77). `target`: the resolved target's display name (`spec.named`, T86.2).
 */
export function pcResponseText(spec: PcToolSpec, r: PcResponse, params?: Record<string, unknown>, target?: string, title?: string, titleSource?: string): LocalToolResult {
  // T92: opened, but not seen in front; the model must not leave that out.
  const place = windowPlace(r.data);
  const note = place === "behind" || place === "unknown" ? ` ${NOT_IN_FRONT_NOTE}` : "";
  if (spec.named && target !== undefined) {
    const user = spec.named(target, r.data);
    const model = spec.named(externalText(EXTERNAL_SOURCES.pc, target), r.data); // the name comes from the PC
    if (r.code === "done" && r.ok) return { text: `${model.done}${note}`, isError: false, user: userText(user.done, "done") };
    if (r.code !== "done" && r.code !== "already_locked") {
      const said = user.codes[r.code];
      if (said !== undefined) return { text: `${model.codes[r.code]} ${NO_FALLBACK}`, isError: true, user: userText(said, "error") };
    }
  }
  if (r.code === "done" && r.ok) {
    const done = (name?: string) => (spec.doneText ? spec.doneText(r.data, params, name) : spec.done);
    const model = done(title !== undefined ? externalText(titleSource ?? EXTERNAL_SOURCES.series, title) : undefined);
    return { text: `${model}${note}`, isError: false, user: userText(done(titleSource === undefined ? title : undefined), "done") };
  }
  if (r.code === "already_locked" && r.ok && spec.name === PC_LOCK_TOOL) {
    return { text: PC_TOOLS_TEXT.alreadyLocked, isError: false, user: userText(PC_TOOLS_TEXT.alreadyLocked, "done") };
  }
  // An inconsistent answer (ok:false with done, or already_locked for a power action) is not a success.
  if (r.code === "done" || r.code === "already_locked") {
    return { text: PC_TOOLS_TEXT.codes.failed, isError: true, user: userText(PC_USER_TEXT.codes.failed, "error") };
  }
  return {
    text: spec.codes?.[r.code] ?? PC_TOOLS_TEXT.codes[r.code],
    isError: true,
    user: userText(spec.userCodes?.[r.code] ?? PC_USER_TEXT.codes[r.code], "error"),
  };
}

/** How the PC lists (apps T31, games T33) are fetched: over the channel, one list per `full` period of the PC state. */
function listOptions(o: PcToolsOptions): PcAppInventoryOptions {
  return {
    channel: o.channel,
    // A new agent connection replaces the old one without leaving `full` (same `since`): its connect time tells them apart.
    generation: () => {
      const s = o.state?.();
      if (s?.state !== "full") return undefined;
      return `${o.channel()?.agent?.()?.connectedAt ?? "?"}|${s.since}`;
    },
    ...(o.log ? { log: o.log } : {}),
  };
}

/** The `shadow-pc` tools of the table above. */
export function pcTools(
  o: PcToolsOptions,
  specs: readonly PcToolSpec[] = pcToolSpecs({
    sites: { permissions: o.permissions, ...o.sites },
    apps: o.apps ?? new PcAppInventory(listOptions(o)),
    games: o.games ?? new PcGameInventory(listOptions(o)),
    gameMode: new PcGameMode({ state: () => o.state?.(), ...(o.log ? { log: o.log } : {}), ...o.gameMode }),
  }),
): LocalTool[] {
  const log = (level: "info" | "warn", msg: string) => o.log?.(level, `[shadow-core] pc tool ${msg}`);
  const desktop = () => o.state?.().pc ?? null;
  const openWhileLocked = o.openWhileLocked ?? PC_OPEN_WHILE_LOCKED;
  // New rows per turn (MAX_NEW_PC_ROWS_PER_TURN), shared by every tool of this service.
  const newRows = new Map<string, number>();
  // Every call through the Core's gate carries its turn (Session.gate sets `origin.turnId`); a call
  // without one (a direct handler call in tests) has no turn to count against and is not limited.
  const turnKey = (ctx: LocalCallContext) => (ctx.origin.turnId !== undefined ? `${ctx.origin.sessionId ?? ""}|${ctx.origin.turnId}` : undefined);
  /** Reserves one new row for the call's turn; false at the limit. */
  const reserveNewRow = (key: string | undefined): boolean => {
    if (key === undefined) return true;
    const n = newRows.get(key) ?? 0;
    if (n >= MAX_NEW_PC_ROWS_PER_TURN) return false;
    newRows.delete(key); // re-insert: the most recent turn last
    newRows.set(key, n + 1);
    while (newRows.size > MAX_TRACKED_TURNS) {
      const oldest = newRows.keys().next().value;
      if (oldest === undefined) break;
      newRows.delete(oldest);
    }
    return true;
  };
  const releaseNewRow = (key: string | undefined) => {
    if (key === undefined) return;
    const n = newRows.get(key);
    if (n !== undefined) newRows.set(key, Math.max(0, n - 1));
  };
  return specs.map((spec): LocalTool => {
    const power = PC_POWER_TOOLS.includes(spec.name);
    /** docs/11 D8: a locked PC refuses window-opening actions only with the switch off. */
    const refuseLocked = !openWhileLocked;
    /** One action-log line (docs/11 D9). Never throws; the sink warns on its own failures. */
    /**
     * `rowId`: known by the caller (null = none); undefined = looked up from `ref` (read only, never creates one).
     * Resolves once the line is written (or its failure warned); never rejects.
     */
    const record = (ctx: LocalCallContext, decision: PcActionDecision, ref: PcTargetRef | undefined, confirm: PcActionConfirm, rowId?: string | null): Promise<void> => {
      if (!o.actions) return Promise.resolve();
      try {
        const pc = desktop();
        const looked = rowId === undefined && ref ? o.permissions.lookup(ref) : undefined;
        const row = rowId !== undefined ? rowId : looked && "rowId" in looked ? looked.rowId : null;
        return o.actions.append({
          device: ctx.origin.device ?? null,
          sessionId: ctx.origin.sessionId ?? null,
          turnId: ctx.origin.turnId ?? null,
          tier: ctx.origin.tier ?? null,
          tool: spec.name,
          action: spec.action,
          row,
          label: ref?.label ?? null,
          decision,
          confirm,
          state: pc ? { locked: pc.locked, fullscreen: pc.fullscreen } : null,
        }).catch(() => {});
      } catch {
        // logging must never change the call
        return Promise.resolve();
      }
    };
    /** On, or off / missing but granted by hand for exactly this call and this row (T93, `ctx.grantOnce`). An unavailable list never is. */
    const rowAllows = (ctx: LocalCallContext, row: PcLookup): boolean =>
      row.state === "on" || (ctx.grantOnce === true && (row.state === "off" || row.state === "missing") && row.rowId === ctx.expectRowId);
    /** The permission row of `ref`: undefined when on, otherwise the refusal (recorded when `refusal`). */
    const rowRefusal = async (ctx: LocalCallContext, ref: PcTargetRef, confirm: PcActionConfirm, refusal: boolean): Promise<LocalToolResult | undefined> => {
      const row = o.permissions.lookup(ref);
      if (rowAllows(ctx, row)) return undefined;
      if (row.state === "unavailable" || row.state === "invalid") {
        log("warn", `${spec.name}: refused, permission list ${row.state}`);
        void record(ctx, "unavailable", ref, confirm, null);
        const why = row.state === "unavailable" && row.only ? PC_USER_TEXT.rowsUnavailable : PC_USER_TEXT.listUnavailable;
        return { text: `${why} ${NO_FALLBACK}`, isError: true, user: userText(why, "error") };
      }
      if (!refusal) {
        // After the confirmation: the switch was turned off meanwhile; no second refusal is counted.
        log("info", `${spec.name}: not allowed after the confirmation (row ${row.state})`);
        void record(ctx, "not_allowed", ref, confirm, row.rowId);
        return notAllowedResult(ref, false);
      }
      // A new row counts against the turn's limit (reserved before the write, so parallel calls cannot pass it).
      const key = turnKey(ctx);
      if (row.state === "missing" && !reserveNewRow(key)) {
        log("info", `${spec.name}: not allowed (no row; ${MAX_NEW_PC_ROWS_PER_TURN} new rows this turn already, none added)`);
        void record(ctx, "not_allowed", ref, null, null);
        return notAllowedResult(ref, false);
      }
      // T37: a learned rule never creates a row, also when the row is only being deleted while it is looked up above.
      const rec = await o.permissions.recordRefusal(ref, ctx.origin.learnedRule === true ? { existingOnly: true } : undefined);
      if (row.state === "missing" && !(rec.ok && rec.created)) releaseNewRow(key);
      if (!rec.ok && rec.reason === "missing") {
        log("info", `${spec.name}: target is not the claimed row`);
        void record(ctx, "not_found", undefined, null);
        return targetChangedResult();
      }
      log("info", `${spec.name}: not allowed (row ${row.rowId} ${row.state}${rec.ok ? "" : `, not recorded: ${rec.reason}`})`);
      void record(ctx, "not_allowed", ref, null, row.rowId);
      return notAllowedResult(ref, rec.ok);
    };
    return {
      name: spec.name,
      description: spec.description,
      shape: spec.shape ?? {},
      annotations: spec.annotations,
      async prepare(args, ctx) {
        // a. Target (docs/11 D4/D5). A target that does not exist adds no row.
        const res: PcResolution = spec.resolve
          ? await spec.resolve(args)
          : { ok: true, ref: rowRef(spec), ...(spec.confirmText !== undefined ? { summary: spec.confirmText } : {}) };
        if (!res.ok) {
          log("info", `${spec.name}: target ${res.decision}`);
          void record(ctx, res.decision, undefined, null);
          if (res.user === undefined) return { text: res.text, isError: true };
          const user = userText(res.user, res.decision === "not_allowed" ? "denied" : "error");
          const gone = spec.opensWindow === true && (res.decision === "not_found" || res.decision === "not_allowed");
          return { text: res.text, isError: true, user: gone ? targetGone(user) : user };
        }
        // Tier 0 (T36): the call must reach the row its `‹hedef›` claimed, never another one the name
        // resolves to now (e.g. a prefix match after that app was removed). Nothing runs, no row changes.
        if (ctx.expectRowId !== undefined) {
          const looked = o.permissions.lookup(res.ref);
          // T37: a learned rule never creates a row either, so one deleted meanwhile is "not the claimed row" too.
          const gone = ctx.origin.learnedRule === true && looked.state === "missing";
          if (gone || ("rowId" in looked && looked.rowId !== ctx.expectRowId)) {
            log("info", `${spec.name}: target is not the claimed row`);
            void record(ctx, "not_found", undefined, null);
            return targetChangedResult();
          }
        }
        // b. Desktop state (docs/11 D8), window-opening actions only. Locked: tried anyway (T31.1; games too since T33
        // 2026-12-12) unless switched off.
        const pc = desktop();
        if (spec.opensWindow && pc?.locked && refuseLocked) {
          log("info", `${spec.name}: refused, PC locked`);
          void record(ctx, "locked", res.ref, null);
          return { text: PC_TOOLS_TEXT.desktopLocked, isError: true, user: userText(PC_USER_TEXT.desktopLocked, "error") };
        }
        const fullscreen = spec.opensWindow === true && pc?.fullscreen === true;
        // T77: a `write` tool may ask for one call (`res.confirm`, relative volume); that is the level rule, not D8.
        const askLevel = spec.level === "confirm" || res.confirm === true;
        const confirm: PcActionConfirm = fullscreen ? "fullscreen" : askLevel ? "level" : null;
        // c. The permission row: a refusal is terminal (decision 2).
        const refused = await rowRefusal(ctx, res.ref, null, true);
        if (refused) {
          // T87: only a row that is off ("denied"), never an unavailable list.
          const row = refused.user?.status === "denied" ? o.permissions.lookup(res.ref) : undefined;
          if (row && "rowId" in row) ctx.origin.pcRefused?.({ tool: spec.name, args, rowId: row.rowId, label: res.ref.label, action: spec.action });
          return refused;
        }
        const prepared: PcPrepared = {
          ref: res.ref,
          confirm,
          ...(res.target !== undefined ? { target: res.target } : {}),
          ...(res.params !== undefined ? { params: res.params } : {}),
          ...(res.fallbackParams !== undefined ? { fallbackParams: res.fallbackParams } : {}),
          ...(res.title !== undefined ? { title: res.title } : {}),
          ...(res.complete !== undefined ? { complete: res.complete } : {}),
        };
        const summary = fullscreen ? (spec.fullscreenAsk ?? PC_TOOLS_TEXT.fullscreenAsk)(res.ref.label) : res.summary;
        return { plan: { data: prepared, ...(summary !== undefined ? { summary } : {}), ...(fullscreen || res.confirm === true ? { confirm: true } : {}) } };
      },
      notRun(_args, ctx, reason: LocalNotRunReason) {
        if (reason === "denied") return; // cancelled, read-only, tier, turn over: nothing was decided about the PC
        const prepared = isPrepared(ctx.prepared) ? ctx.prepared : undefined;
        // `unavailable` before `prepare` has no resolved target; a fixed one is known anyway.
        const ref = prepared?.ref ?? (spec.resolve ? undefined : rowRef(spec));
        void record(ctx, reason, ref, reason === "unavailable" ? null : (prepared?.confirm ?? (spec.level === "confirm" ? "level" : null)));
      },
      async handler(_args, ctx) {
        // The plan of `prepare` (always there through the gateway); without one, the fixed target.
        const prepared: PcPrepared = isPrepared(ctx.prepared)
          ? ctx.prepared
          : { ref: rowRef(spec), confirm: spec.level === "confirm" ? "level" : null };
        // docs/11 D4 re-check: the switch may have been turned off while the confirmation was open.
        const refused = await rowRefusal(ctx, prepared.ref, prepared.confirm, false);
        if (refused) return refused;
        // docs/11 D8 re-check (only where locked is refused): the PC may have been locked meanwhile.
        if (spec.opensWindow && refuseLocked && desktop()?.locked) {
          log("info", `${spec.name}: refused after the confirmation, PC locked`);
          void record(ctx, "locked", prepared.ref, prepared.confirm);
          return { text: PC_TOOLS_TEXT.desktopLocked, isError: true, user: userText(PC_USER_TEXT.desktopLocked, "error") };
        }
        const channel = o.channel();
        if (!channel) {
          log("warn", `${spec.name}: no agent channel`);
          void record(ctx, "unavailable", prepared.ref, prepared.confirm);
          return { text: PC_TOOLS_TEXT.noChannel, isError: true, user: userText(PC_USER_TEXT.noChannel, "error") };
        }
        // T87: this row's command went through, so an earlier refusal of it in this turn is settled.
        const ran = (result: LocalToolResult): LocalToolResult => {
          const row = result.isError ? undefined : o.permissions.lookup(prepared.ref);
          if (row && "rowId" in row) ctx.origin.pcRan?.({ tool: spec.name, rowId: row.rowId });
          return result;
        };
        if (spec.run) {
          const result = await spec.run(ctx, {
            // Read again: the channel may have been replaced between the answer and a later request.
            request: async (timeoutMs) => {
              const r = await (o.channel() ?? channel)
                .request({ op: "run", action: spec.name }, { timeoutMs })
                .catch((): PcResponse => ({ requestId: "?", ok: false, code: "failed" }));
              log(r.ok ? "info" : "warn", `${spec.name}: ${r.requestId} -> ${r.ok ? "ok" : "not ok"} ${r.code}`);
              return r;
            },
            allowed: () => rowAllows(ctx, o.permissions.lookup(prepared.ref)),
            record: (decision) => void record(ctx, decision, prepared.ref, prepared.confirm),
          });
          return ran(result);
        }
        // Power: logged (written, not just queued) before it is sent; its completion cannot be observed (docs/11 D4).
        if (power) {
          // Not sent for a turn already gone (cancelled, over, or the PC left the channel: `ctx.signal`
          // carries the gateway's interruption too): no line (as the gateway's `denied`, nothing ran).
          const gone = () => ctx.signal?.aborted === true || ctx.isCurrent?.() === false;
          if (gone()) return { text: PC_TOOLS_TEXT.turnGone, isError: true };
          await record(ctx, "submitted", prepared.ref, prepared.confirm);
          // docs/11 D4 "turn still current", right before sending: the turn may have ended while the
          // line was written. The `submitted` line cannot be taken back (append-only), so a second
          // `failed` line closes it, the same pair a failed power request leaves: it was not carried out.
          if (gone()) {
            log("info", `${spec.name}: not sent, the turn ended or the PC left while it was logged`);
            await record(ctx, "failed", prepared.ref, prepared.confirm);
            return { text: PC_TOOLS_TEXT.turnGone, isError: true };
          }
        }
        const completed = await prepared.complete?.(ctx.signal);
        if (completed) {
          // It took time: the turn may be over and the switch off by now. Nothing was sent yet.
          if (ctx.signal?.aborted === true || ctx.isCurrent?.() === false) return { text: PC_TOOLS_TEXT.turnGone, isError: true };
          const off = await rowRefusal(ctx, prepared.ref, prepared.confirm, false);
          if (off) return off;
        }
        let params = completed?.params ?? prepared.params;
        const fallbackParams = completed?.fallbackParams ?? prepared.fallbackParams;
        const send = () =>
          channel.request({
            op: "run",
            action: spec.name,
            ...(prepared.target !== undefined ? { target: prepared.target } : {}),
            ...(params !== undefined ? { params } : {}),
          });
        let r = await send();
        // `rejected` is a refusal before anything ran, so this one repeat cannot open two pages.
        if (r.code === "rejected" && fallbackParams && ctx.signal?.aborted !== true) {
          log("info", `${spec.name}: ${r.requestId} -> rejected, sent again in the older form`);
          params = fallbackParams;
          r = await send();
        }
        log(r.ok ? "info" : "warn", `${spec.name}: ${r.requestId} -> ${r.ok ? "ok" : "not ok"} ${r.code}`);
        // T98.5. Not once the signal is aborted: the model then gets the gateway's interruption text, not this answer.
        if (!r.ok && PC_EXPECTED_CODES.get(spec.name)?.includes(r.code) && ctx.signal?.aborted !== true) ctx.origin.expectedResult?.(ctx.toolUseID);
        const decision = pcAnswerDecision(r);
        // A power action that went through, or whose PC dropped the channel while going down, is already logged.
        if (!power || (decision !== "done" && r.code !== "interrupted")) void record(ctx, decision, prepared.ref, prepared.confirm);
        let result = ran(pcResponseText(spec, r, params, prepared.ref.label, completed?.title ?? prepared.title, completed?.titleSource));
        if (spec.opensWindow && r.code === "not_found" && result.user) result = { ...result, user: targetGone(result.user) };
        if (completed?.note !== undefined && !result.isError) {
          result = { ...result, text: `${completed.note} ${result.text}`, user: userText(`${completed.note} ${result.user?.text ?? result.text}`, "done") };
        }
        // docs/11 D8 (T31.1): opened while the PC is (still) locked; the user only sees it after unlocking.
        if (spec.opensWindow && decision === "done" && !result.isError && desktop()?.locked === true) {
          const locked = (text: string) => `${text} ${PC_USER_TEXT.openedWhileLocked}`;
          return { text: locked(result.text), isError: false, user: userText(locked(result.user?.text ?? result.text), "done") };
        }
        return result;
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
