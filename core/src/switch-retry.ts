/**
 * Light → switch retry (T70): one shared rule for the model path
 * (`McpGateway.call`) and tier 0 (`runDirectPlan`).
 *
 * A relay (e.g. a Sonoff) that drives a lamp often lives in Home Assistant's
 * `switch` domain. "Yatak odası ışığını kapat" then reaches HA as
 * `intent__HassTurnOff {name, domain: ["light"]}`, HA answers "not found", and
 * the user hears "no such device". So: when a generic on/off intent
 * (`SWITCH_TOOLS`) was called with `domain` exactly `light` (the string or a
 * one-element list) and HA answered with a tool error that clearly means
 * "not found", the same call is made once more with `domain: ["switch"]`.
 *
 * - Only those two intents: `light__HassLightSet` carries light-only arguments
 *   (brightness), which mean nothing on a switch.
 * - Only a tool-level HA error whose text `classifyToolError` puts in
 *   `not_found` (dev-notes.ts; "Error calling tool: MatchFailedError …",
 *   "… not found", `no_valid_targets` …). Unknown texts, other errors,
 *   protocol errors, denials and transport failures are never retried.
 * - Exactly one retry; the retried call is never retried again.
 * - The retry is a new call through the caller's full permission gate (not a
 *   reuse of the first decision): a switch is a different target class
 *   (docs/14 Decision 14: a non-outlet switch always asks), so the first
 *   call's approval must not carry over. The caller decides how (`run`).
 * - Result: the retry's, unless the retry is "not found" too; then the first
 *   call's (the model asked for a light, it gets the light's answer).
 */
import { classifyToolError } from "./dev-notes.js";
import { SWITCH_TOOLS } from "./router-config.js";

/** The domain tried after `light`. */
export const RETRY_DOMAIN = "switch";

/**
 * The arguments of the switch retry for `tool` / `args`, or undefined when the
 * call is not one the rule covers. `tool` is the service-relative name
 * (`intent__HassTurnOff`).
 */
export function switchRetryArgs(tool: string, args: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
  if (!(SWITCH_TOOLS as readonly string[]).includes(tool)) return undefined;
  const d = args.domain;
  const lightOnly = d === "light" || (Array.isArray(d) && d.length === 1 && d[0] === "light");
  return lightOnly ? { ...args, domain: [RETRY_DOMAIN] } : undefined;
}

/**
 * HA's target-matching failures: the subset of dev-notes' `not_found` pattern
 * that speaks of an entity / device / name (intent `MatchFailedError`, its
 * response code `no_valid_targets`, "no entity named …", "Entity x not
 * found", "unknown entity"). Left out on purpose: a missing service, file or
 * an unspecified target ("Service light.turn_off not found", "No such file",
 * "No target specified") — none of them says the light was not found.
 */
const TARGET_NOT_FOUND =
  /\bmatch ?failed|\bno_valid_targets\b|\bno (?:matching )?(?:entity|entities|device|devices)\b(?! (?:was |were )?(?:specified|given))|\bunknown (?:entity|device|name)\b|\bentity\b[^\n]{0,120}?\bnot found\b/;

/**
 * Whether a tool-level error text of the service clearly says the target was
 * not found: `classifyToolError` must say `not_found` (so a timeout or a
 * refusal never counts) and the text must be one of HA's target-matching
 * failures (TARGET_NOT_FOUND).
 */
export function isNotFoundError(text: string): boolean {
  if (classifyToolError(text) !== "not_found") return false;
  return TARGET_NOT_FOUND.test(text.slice(0, 2_000).toLowerCase());
}

export interface SwitchRetryOutcome<R> {
  result: R;
  /** The switch call was made (whatever its result). */
  retried: boolean;
  /** The returned result is the switch call's. */
  switched: boolean;
}

/**
 * Runs `run(args)`; when the rule applies and `notFound` says the result is
 * HA's "not found", runs `run(switchArgs, true)` once. `onRetry` is told
 * before the retry (logging: tool name and domains only, never the arguments).
 */
export async function withSwitchRetry<R>(
  tool: string,
  args: Record<string, unknown>,
  run: (args: Record<string, unknown>, retry: boolean) => Promise<R>,
  notFound: (result: R) => boolean,
  onRetry?: () => void,
): Promise<SwitchRetryOutcome<R>> {
  const first = await run(args, false);
  const retryArgs = switchRetryArgs(tool, args);
  if (!retryArgs || !notFound(first)) return { result: first, retried: false, switched: false };
  onRetry?.();
  const second = await run(retryArgs, true);
  return notFound(second) ? { result: first, retried: true, switched: false } : { result: second, retried: true, switched: true };
}
