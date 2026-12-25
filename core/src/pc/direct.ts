/**
 * Tier 0 for the PC (docs/11 D7, vault plan T36, old T17.10): router.yaml rules with
 * `service: shadow-pc` run a PC tool without a model.
 *
 * **Same flow as a model call.** The session hands every call to the gateway's
 * `call()` for `shadow-pc` with the turn's own gate (`Session.gate`), so a tier-0 PC
 * command goes through exactly what a model's call goes through (docs/11 D4, T30
 * `pc/tools.ts`): the PC state (T13.2), target resolution, the D8 lock / fullscreen
 * rules, the permission row (a missing or switched-off row is refused, recorded off,
 * "Bu komut izinli değil."; never a confirmation), the gate (`write` runs, `confirm`
 * asks: power always), the re-check after a confirmation, the action log (D9). Tier 0
 * has no way around any of it.
 *
 * **What the user hears.** The PC tools give their Turkish text beside the model text
 * (`LocalToolResult.user`, read with `userTextOf`); tier 0 says that. Without one:
 * - the gate never ran (an ambiguous name, the PC state changed meanwhile): nothing ran
 *   and no row was added, so the turn goes to the model (`fallback`), which can ask back.
 *   A refusal is never handed to the model: every refusal of the flow (row, list, lock,
 *   deny list, private address, not found) carries its user text.
 * - a `pc_open` call resolves to another row than the claimed one: nothing runs
 *   (`expectRowId`, checked in the flow before the row and the gate). Claimed by an app row's
 *   **alias** (T86.3), the turn then goes to the model instead: an alias is only a name that once
 *   resolved to the row (kept from refusals, never typed by the user), and the matching may have
 *   changed since ("chrome" on the "Chrome Uzaktan Masaüstü" row). The same when the name fits no app
 *   at all, or only a denied one. The stored alias stays.
 * - the gate refused: the router.yaml `direct.messages` texts, as for a Home Assistant
 *   rule (`declined`, `read_only`; a cancel says nothing).
 * - the gate allowed but no user text came back (the PC left the channel, the turn
 *   ended): "the command may or may not have run", never a retry.
 *
 * **Waking (T36.1).** The `pc-wake` rule ("bilgisayarı aç") runs `pc_wake` of `shadow-wake`
 * the same way (the session hands it that service's gateway call, with the same gate). Its
 * state check is the other way round: the tool is for the PC being off (or `dev`), so it is
 * refused only while the PC is on (`wakeToolVisible`), with "Bilgisayar zaten açık."; the
 * handler's own agent-channel check (T68.3) answers the same. No permission row: `pc_wake`
 * keeps its code-fixed `write` level (read-only mode refuses it at the gate).
 *
 * **`‹hedef›` claim** (`claimPcTarget`): "‹hedef› aç / başlat / çalıştır" matches only a
 * name that is the label or an alias of exactly one `open_app` / `open_site` / `play_game`
 * row (on or off). So the first "Steam'i aç" goes to the model, which resolves it and adds
 * the row; later ones are tier 0. The router asks before HA's `device-on`. A name that fits
 * nothing, or several rows, is not claimed and the router goes on. Games first (T33, docs/11
 * D5): when a game row and other rows fit the same name, the game row is the one claimed (the
 * same rule as `pc_open_app`, which never opens a game as an app, e.g. an old "World of
 * Warcraft" app row from before T33).
 *
 * **Learned PC rules** (T37, off by default) give the same plan as `pc-open`, so all of the above holds for
 * them; the session only adds that such a call never creates a row (`ToolCallOrigin.learnedRule`).
 */
import type { DirectOutcome } from "../direct.js";
import { userTextOf, type GatewayToolResult } from "../mcp-gateway.js";
import type { PermissionDecision } from "../model-provider.js";
import type { PcStateName } from "../pc-state.js";
import { PC_FOCUS_RULE_TOOL, PC_OPEN_RULE_TOOL, type DirectPlan, type PcOpenTarget, type PcTargetPurpose } from "../router-config.js";
import { cleanTurkish, fold } from "../turkish.js";
import { APPS_USER_TEXT, spokenAppForms } from "./apps.js";
import { GAMES_USER_TEXT } from "./games.js";
import { SITES_USER_TEXT, siteArgForRow } from "./sites.js";
import { PC_STATE_TEXT, pcToolVisible } from "./tool-availability.js";
import { PC_USER_TEXT } from "./tools.js";
import { WAKE_TOOL, WAKE_USER_TEXT, wakeToolVisible } from "./wake-tool.js";

/** Tier 0's own texts (Turkish, for the user). */
export const PC_DIRECT_TEXT = {
  /** The gate allowed the call, but no answer came back (the PC left, the turn ended): it may have run. */
  unknown: "Bilgisayardan yanıt alınamadı; komutun yapılıp yapılmadığı bilinmiyor.",
  /** The PC state refuses the tool (docs/13 §2.2). */
  state: (state: PcStateName) => `${PC_STATE_TEXT[state]} Bu komut şu an çalışmıyor.`,
} as const;

/** One call through the gateway, as the session reports it. */
export interface PcCallReport {
  result: GatewayToolResult;
  /** The gate's decision; absent when the call ended before the gate (the PC flow's `prepare`, the PC state). */
  gate?: PermissionDecision;
  /** The turn was cancelled meanwhile. */
  aborted: boolean;
}

export interface PcDirectDeps {
  /** `McpGateway.call("shadow-pc", tool, args, <the turn's gate>, {expectRowId, grantOnce})`; never throws. */
  call(tool: string, args: Record<string, unknown>, expectRowId?: string, grantOnce?: true): Promise<PcCallReport>;
  /** The PC state now (docs/13 §2.1). */
  state(): PcStateName;
}

/** The tool and arguments of a PC plan; undefined when a `pc_open` plan has no claimed target. */
export function pcPlanCall(plan: DirectPlan): { tool: string; args: Record<string, unknown>; expectRowId?: string; grantOnce?: true } | undefined {
  if (plan.pcRetry) {
    const { tool, args, rowId } = plan.pcRetry;
    return { tool, args: { ...args }, expectRowId: rowId, ...(plan.pcGrantOnce ? { grantOnce: true as const } : {}) };
  }
  if (plan.tool === PC_OPEN_RULE_TOOL || plan.tool === PC_FOCUS_RULE_TOOL) {
    return plan.pcTarget ? { tool: plan.pcTarget.tool, args: { ...plan.pcTarget.args }, expectRowId: plan.pcTarget.rowId } : undefined;
  }
  // T77: pc_media / pc_volume carry the rule's fixed op (and the captured percent of a set rule).
  return { tool: plan.tool, args: plan.pcArgs ? { ...plan.pcArgs } : {} };
}

/** Answers that say an alias does not lead to its row's app any more (header); a refusal, a missing list or a locked PC is final. */
const ALIAS_MOVED: ReadonlySet<string> = new Set([PC_USER_TEXT.targetChanged, APPS_USER_TEXT.notFound, APPS_USER_TEXT.denied]);

/** Answers of the PC flow that say a claimed target is not there any more, or may not be opened (T37). */
const TARGET_GONE: ReadonlySet<string> = new Set([
  ...ALIAS_MOVED,
  GAMES_USER_TEXT.notFound,
  SITES_USER_TEXT.notFound,
  SITES_USER_TEXT.notHost,
  SITES_USER_TEXT.privateAddress,
]);

/**
 * T37: why a run of a learned PC rule failed on the rule's own account (counts toward its suspension): the row it
 * claimed leads to another target now, or to none (renamed, removed, denied). Undefined for everything else: a
 * success, and the neutral ends (row off, PC off or locked, no session, a "no", cancelled, an uncertain run).
 */
export function learnedPcFailure(outcome: DirectOutcome): string | undefined {
  if (outcome.kind === "fallback") return outcome.reason === "pc_alias_moved" ? outcome.reason : undefined;
  return outcome.kind === "reply" && outcome.status !== "done" && TARGET_GONE.has(outcome.text) ? "pc_target_gone" : undefined;
}

/** Runs one PC tier-0 plan (header). Never throws (the gateway's call does not). */
export async function runPcDirectPlan(plan: DirectPlan, deps: PcDirectDeps): Promise<DirectOutcome> {
  const m = plan.messages;
  const call = pcPlanCall(plan);
  if (!call) return { kind: "fallback", reason: "pc_no_target" };
  // The gateway checks the PC state too, but its text is for the model; this one is for the user.
  const state = deps.state();
  if (call.tool === WAKE_TOOL) {
    if (!wakeToolVisible(state)) return { kind: "reply", text: WAKE_USER_TEXT.alreadyOn, status: "done" };
  } else if (!pcToolVisible(call.tool, state)) {
    return { kind: "reply", text: PC_DIRECT_TEXT.state(state), status: "error" };
  }
  const r = await deps.call(call.tool, call.args, call.expectRowId, call.grantOnce);
  if (r.aborted) return { kind: "cancelled" };
  const user = userTextOf(r.result);
  // Nothing ran and no row changed: the name is another app's, or none's, by now (header).
  if (plan.pcTarget?.byAlias && !r.gate && user && ALIAS_MOVED.has(user.text)) return { kind: "fallback", reason: "pc_alias_moved" };
  if (user) return { kind: "reply", text: user.text, status: user.status };
  if (!r.gate) return { kind: "fallback", reason: "pc_not_run" };
  if (r.gate.behavior === "deny") {
    switch (r.gate.reason) {
      case "cancelled":
        return { kind: "cancelled" };
      case "read_only":
        return { kind: "reply", text: m.read_only, status: "denied" };
      case "declined":
      case "timeout":
        return { kind: "reply", text: m.declined, status: "denied" };
      default:
        return { kind: "reply", text: m.failed, status: "denied" };
    }
  }
  return { kind: "reply", text: PC_DIRECT_TEXT.unknown, status: "error" };
}

// ------------------------------------------------------------------ ‹hedef› claim

/** One permission row's target (permissions.ts `PcRowTargetInfo`; structural, so this module never imports the store). */
export interface PcRowTarget {
  rowId: string;
  action: string;
  kind: string;
  id: string;
  label: string;
  aliases: readonly string[];
}

/** A name as a match key: Turkish-folded words (`cleanTurkish` + `fold`, as router text). */
const key = (s: string) => fold(cleanTurkish(s));
const compact = (k: string) => k.replace(/ /g, "");

/**
 * The row's tool call, for the row actions tier 0 can open; an app row matched by an alias is called with
 * the name as `spoken` (`byAlias`): the folded alias has lost letters the matcher needs ("kitaplığı" → "Kitaplık").
 */
function rowCall(row: PcRowTarget, purpose: PcTargetPurpose, spoken?: string): PcOpenTarget | undefined {
  if (purpose === "focus") {
    if (row.action !== "focus_app" || row.kind !== "app") return undefined;
    return { tool: "pc_focus_app", args: { app: spoken ?? row.label }, rowId: row.rowId, label: row.label, ...(spoken !== undefined ? { byAlias: true as const } : {}) };
  }
  if (spoken !== undefined && row.action === "open_app" && row.kind === "app") {
    return { tool: "pc_open_app", args: { app: spoken }, rowId: row.rowId, label: row.label, byAlias: true };
  }
  if (row.action === "open_app" && row.kind === "app") return { tool: "pc_open_app", args: { app: row.label }, rowId: row.rowId, label: row.label };
  if (row.action === "open_site" && row.kind === "site") {
    return { tool: "pc_open_site", args: { site: siteArgForRow(row.id) }, rowId: row.rowId, label: row.label };
  }
  // The row label is the catalogue label (Battle.net) or the manifest name (Steam); both resolve to the row again.
  if (row.action === "play_game" && (row.kind === "steam" || row.kind === "battlenet")) {
    return { tool: "pc_play_game", args: { game: row.label }, rowId: row.rowId, label: row.label };
  }
  return undefined;
}

/**
 * The one row target (on or off) whose label or alias is the spoken name (header). The spoken
 * forms are those of the app matcher (`spokenAppForms`: as said, then without a case suffix,
 * a trailing "uygulaması" dropped), tried in that order; a form is compared whole (also without
 * spaces: "battlenet" = "Battle.net"), never as a prefix. The first form that fits decides:
 * exactly one row claims it, several rows leave it to the model; game rows first (header).
 * `focus` ("‹hedef›'i öne getir", T92) looks at the `focus_app` rows only, never at an `open_app` one.
 */
export function claimPcTarget(spoken: string, rows: readonly PcRowTarget[], purpose: PcTargetPurpose = "open"): PcOpenTarget | undefined {
  const keyed = rows.flatMap((row) => {
    const target = rowCall(row, purpose);
    if (!target) return [];
    const keysOf = (names: readonly string[]) => new Set(names.map(key).filter((k) => k !== "").flatMap((k) => [k, compact(k)]));
    return [{ row, target, label: keysOf([row.label]), keys: keysOf([row.label, ...row.aliases]) }];
  });
  if (keyed.length === 0) return undefined;
  for (const form of spokenAppForms(spoken)) {
    const k = form.join(" ");
    const all = keyed.filter((r) => r.keys.has(k) || r.keys.has(compact(k)));
    const games = all.filter((r) => r.target.tool === "pc_play_game");
    const hits = games.length > 0 ? games : all;
    const hit = hits[0];
    if (hit && hits.length === 1) return hit.label.has(k) || hit.label.has(compact(k)) ? hit.target : rowCall(hit.row, purpose, spoken);
    if (hits.length > 1) return undefined;
  }
  return undefined;
}
