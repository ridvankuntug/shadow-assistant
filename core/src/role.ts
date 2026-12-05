/**
 * The Core's role (docs/13 §7.7, T21.1/T21.7): `prod` (the Pi Core, and every
 * Core started without SHADOW_ROLE) or `dev` (the development Core the tray
 * starts on the PC with SHADOW_ROLE=dev). Parsed once in `loadConfig`; every
 * place that behaves differently in role dev reads `CoreConfig.role` through
 * the helpers here, so the rules stay in one file:
 *
 * - log lines carry the `[dev] ` prefix (`roleLogPrefix`),
 * - `welcome.features` lists `dev_core`, the UI shows a "GELİŞTİRME" band
 *   (`roleFeatures`),
 * - the Core's own notifications get the `[dev] ` title prefix
 *   (`roleNotificationTitlePrefix`),
 * - urgent notifications are not spoken (`urgentSpeechEnabled`, T21.7).
 *
 * The write link to the Pi (`hello.role:"dev"`, T21.3/T21.4) is not here: Pi side
 * dev-role.ts, development Core side dev-link.ts.
 */
import type { ProtocolFeature } from "./protocol.js";

export type CoreRole = "prod" | "dev";

/**
 * SHADOW_ROLE: unset or blank = `prod`; `prod` / `dev` in any case, trimmed.
 * Anything else = `prod` plus a warning, never a refusal: `prod` is what every
 * Core ran as before T21, and a typo must not keep the Core from starting. The
 * value itself is not echoed (it is free text from the environment).
 */
export function parseRole(v: string | undefined): { role: CoreRole; warning?: string } {
  const s = v?.trim().toLowerCase() ?? "";
  if (s === "" || s === "prod") return { role: "prod" };
  if (s === "dev") return { role: "dev" };
  return { role: "prod", warning: "SHADOW_ROLE is neither prod nor dev; running as prod (docs/13 §7.7)" };
}

/** Prefix of every Core log line in role dev (core.log mixes the tray's and the Core's lines). */
export function roleLogPrefix(role: CoreRole): string {
  return role === "dev" ? "[dev] " : "";
}

/** `message` with `prefix` in front of each of its lines (a multi-line message stays marked); unchanged without a prefix. */
export function prefixLines(prefix: string, message: string): string {
  // Split on "\n" only: a `^`/m regex would also break after the "\r" of a "\r\n".
  return prefix === "" ? message : message.split("\n").map((line) => prefix + line).join("\n");
}

/** The `welcome.features` entry announcing role dev: `dev_core`, nothing in role prod (docs/02 "Features"). */
export function roleFeatures(role: CoreRole): ProtocolFeature[] {
  return role === "dev" ? ["dev_core"] : [];
}

/** Title prefix of the notifications a role-dev Core raises in its own inbox (docs/13 §7.7, K10a). */
export const DEV_NOTIFICATION_PREFIX = "[dev] ";

export function roleNotificationTitlePrefix(role: CoreRole): string {
  return role === "dev" ? DEV_NOTIFICATION_PREFIX : "";
}

/**
 * Urgent speech at all (NotificationCenter `urgentSpeech`): off in rehearsal
 * (T11.5) and in role dev (T21.7: the development Core must not speak an
 * alert next to the Pi Core, which speaks it already). No setting turns it
 * back on.
 */
export function urgentSpeechEnabled(cfg: { rehearsal: boolean; role: CoreRole }): boolean {
  return !cfg.rehearsal && cfg.role !== "dev";
}
